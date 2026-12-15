import { prisma } from "../utils/db";
import { logger as rootLogger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import { withPrismaRetry } from "../utils/prismaRetry";
import {
    cleanStuckDownloads,
    getRecentCompletedDownloads,
} from "../services/lidarr";
import { requestCoalescedLibraryScan } from "../services/coalescedLibraryScan";
import { simpleDownloadManager } from "../services/simpleDownloadManager";
import { yieldToEventLoop } from "../utils/async";
import { resolveDownloadJobMetadata } from "../utils/downloadJobMetadata";
import {
    parseArtistAlbumSubject,
    stripAlbumYearSuffix,
} from "../utils/downloadSubject";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    completeActiveDownloads,
    updateTrackedJob,
} from "../services/downloadJobStatus";

const logger = rootLogger.child("QueueCleaner");
const LIDARR_PAGE_SIZE = 100;
type CompletedDownload = Awaited<
    ReturnType<typeof completeActiveDownloads>
>[number];
type LocalAlbum = { title: string; artist: { name: string } };
type FuzzyMatch = (typeof import("../utils/fuzzyMatch"))["matchAlbum"];

function matchesEitherWay(left: string, right: string): boolean {
    return left.includes(right) || right.includes(left);
}

function localAlbumMatcher(albums: LocalAlbum[], fuzzy: FuzzyMatch) {
    const normalized = albums.map(({ artist, title }) => ({
        artist: artist.name.toLowerCase().trim(),
        title: title.toLowerCase().trim(),
        originalArtist: artist.name,
        originalTitle: title,
    }));
    const exact = new Set(
        normalized.map(({ artist, title }) => `${artist}|${title}`),
    );
    return (artistName: string, albumTitle: string): boolean => {
        const artist = artistName.toLowerCase().trim();
        const title = albumTitle.toLowerCase().trim();
        if (exact.has(`${artist}|${title}`)) return true;
        const contains = normalized.some(
            (album) =>
                matchesEitherWay(album.artist, artist) &&
                matchesEitherWay(album.title, title),
        );
        return (
            contains ||
            normalized.some((album) =>
                fuzzy(
                    artistName,
                    albumTitle,
                    album.originalArtist,
                    album.originalTitle,
                    0.75,
                ),
            )
        );
    };
}

async function loadLocalCandidates() {
    const active = await withPrismaRetry(
        "reconcileWithLocalLibrary.downloadJob.findMany.processing",
        () =>
            prisma.downloadJob.findMany({
                where: { status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES } },
                select: { id: true, metadata: true },
            }),
    );
    return active.flatMap(({ id, metadata }) => {
        const { artistName, albumTitle } = resolveDownloadJobMetadata(metadata);
        return artistName && albumTitle ? [{ id, artistName, albumTitle }] : [];
    });
}

async function recordRetry(title: string): Promise<void> {
    const parsed = parseArtistAlbumSubject(title);
    if (parsed.artist === title) return;
    const album = stripAlbumYearSuffix(parsed.album);
    if (!album) return;
    const matches = await withPrismaRetry(
        "runCleanup.downloadJob.findMany.matchingJobs",
        () =>
            prisma.downloadJob.findMany({
                where: {
                    status: "processing",
                    subject: { contains: album, mode: "insensitive" },
                },
                select: {
                    id: true,
                    metadata: true,
                    updatedAt: true,
                    lidarrRef: true,
                },
            }),
    );
    for (const job of matches) {
        const { metadata } = resolveDownloadJobMetadata(job.metadata);
        const retryCount =
            typeof metadata.retryCount === "number"
                ? metadata.retryCount + 1
                : 1;
        await withPrismaRetry(
            "runCleanup.downloadJob.update.retryMetadata",
            () =>
                updateTrackedJob(job, {
                    retryCount,
                    lastError:
                        "Import failed - searching for alternative release",
                }),
        );
    }
}

// Retry an uncertain commit with one stable timestamp. Re-read only the
// originally selected IDs when the retry cannot report every completion.
async function completeWithRetry(
    label: string,
    ids: string[],
): Promise<CompletedDownload[]> {
    if (!ids.length) return [];
    const completedAt = new Date();
    let attempts = 0;
    return withPrismaRetry(label, async () => {
        attempts++;
        const completed = await completeActiveDownloads(ids, completedAt);
        if (attempts === 1 || completed.length === ids.length) return completed;
        return prisma.downloadJob.findMany({
            where: { id: { in: ids }, status: "completed", completedAt },
            select: { id: true, discoveryBatchId: true },
        });
    });
}

async function recoverImportedJobs(mbid: string, downloadId: unknown) {
    const references =
        typeof downloadId === "string" && downloadId.trim()
            ? [{ lidarrRef: downloadId }]
            : [];
    const jobs = await withPrismaRetry(
        "runCleanup.downloadJob.findMany.orphaned",
        () =>
            prisma.downloadJob.findMany({
                where: {
                    status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
                    OR: [{ targetMbid: mbid }, ...references],
                },
                select: { id: true },
            }),
    );
    return completeWithRetry(
        "runCleanup.downloadJob.updateMany.recoverCompleted",
        jobs.map((job) => job.id),
    );
}

class QueueCleanerService {
    private isRunning = false;
    private checkInterval = 30000; // 30 seconds when active
    private emptyQueueChecks = 0;
    private maxEmptyChecks = 3; // Stop after 3 consecutive empty checks
    private timeoutId?: NodeJS.Timeout;

    // Cached dynamic imports (lazy-loaded once, reused on subsequent calls)
    private discoverWeeklyService:
        | (typeof import("../services/discoverWeekly"))["discoverWeeklyService"]
        | null = null;
    private matchAlbum:
        (typeof import("../utils/fuzzyMatch"))["matchAlbum"] | null = null;

    /**
     * Get discoverWeeklyService (lazy-loaded and cached)
     */
    private async getDiscoverWeeklyService() {
        if (!this.discoverWeeklyService) {
            const module = await import("../services/discoverWeekly");
            this.discoverWeeklyService = module.discoverWeeklyService;
        }
        return this.discoverWeeklyService;
    }

    /**
     * Get matchAlbum function (lazy-loaded and cached)
     */
    private async getMatchAlbum() {
        if (!this.matchAlbum) {
            const module = await import("../utils/fuzzyMatch");
            this.matchAlbum = module.matchAlbum;
        }
        return this.matchAlbum;
    }

    /**
     * Start the polling loop
     * Safe to call multiple times - won't create duplicate loops
     */
    async start() {
        if (this.isRunning) {
            logger.debug(" Queue cleaner already running");
            return;
        }

        this.isRunning = true;
        this.emptyQueueChecks = 0;
        logger.debug(" Queue cleaner started (checking every 30s)");

        await this.runCleanup();
    }

    /**
     * Stop the polling loop
     */
    stop() {
        if (this.timeoutId) {
            clearTimeout(this.timeoutId);
            this.timeoutId = undefined;
        }
        this.isRunning = false;
        logger.debug(" Queue cleaner stopped (queue empty)");
    }

    private recordActivity(count: number, message: string) {
        if (count <= 0) return;
        logger.debug(message);
        this.emptyQueueChecks = 0;
    }

    private async reconcileDownloads() {
        const stale = await simpleDownloadManager.markStaleJobsAsFailed();
        this.recordActivity(stale, `Cleaned up ${stale} stale download(s)`);
        const remote = await simpleDownloadManager.reconcileWithLidarr();
        this.recordActivity(
            remote.reconciled,
            `Reconciled ${remote.reconciled} job(s) with Lidarr`,
        );
        const sync = await simpleDownloadManager.syncWithLidarrQueue();
        this.recordActivity(
            sync.cancelled,
            `Synced ${sync.cancelled} job(s) with Lidarr queue`,
        );
        const local = await this.reconcileWithLocalLibrary();
        this.recordActivity(
            local.reconciled,
            `✓ Reconciled ${local.reconciled} job(s) with local library`,
        );
        const discovery = await this.getDiscoverWeeklyService();
        const stuck = await discovery.checkStuckBatches();
        this.recordActivity(
            stuck,
            `Force-completed ${stuck} stuck discovery batch(es)`,
        );
    }

    private async checkCompletedBatches(completed: CompletedDownload[]) {
        const ids = new Set(
            completed.flatMap((job) =>
                job.discoveryBatchId ? [job.discoveryBatchId] : [],
            ),
        );
        if (ids.size === 0) return;
        const discovery = await this.getDiscoverWeeklyService();
        for (const batchId of ids) {
            logger.debug(`Checking Discovery batch completion: ${batchId}`);
            await discovery.checkBatchCompletion(batchId);
            await yieldToEventLoop();
        }
    }

    private async recoverRecentImports(url: string, apiKey: string) {
        const history = await getRecentCompletedDownloads(url, apiKey, 5);
        let recovered = 0;
        let skipped = 0;
        for (const record of history.slice(0, LIDARR_PAGE_SIZE)) {
            const mbid = record?.album?.foreignAlbumId;
            if (typeof mbid !== "string" || !mbid.trim()) {
                skipped++;
                continue;
            }
            const completed = await recoverImportedJobs(
                mbid,
                record.downloadId,
            );
            recovered += completed.length;
            await this.checkCompletedBatches(completed);
            if (completed.some((job) => !job.discoveryBatchId)) {
                await requestCoalescedLibraryScan(
                    null,
                    "queue-cleaner-recovery",
                );
            }
        }
        this.recordActivity(
            recovered,
            `Recovered ${recovered} orphaned job(s)`,
        );
        if (skipped > 0 && this.emptyQueueChecks === 0) {
            logger.debug(`   (Skipped ${skipped} incomplete download records)`);
        }
        return recovered;
    }

    private async checkActivity(removed: number, recovered: number) {
        const active = await withPrismaRetry(
            "runCleanup.downloadJob.count.active",
            () =>
                prisma.downloadJob.count({
                    where: { status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES } },
                }),
        );
        if (removed > 0 || recovered > 0 || active > 0) {
            this.emptyQueueChecks = 0;
            return;
        }
        this.emptyQueueChecks++;
        if (this.emptyQueueChecks >= this.maxEmptyChecks) this.stop();
    }

    private async runCleanup() {
        if (!this.isRunning) return;
        try {
            const settings = await getSystemSettings();
            if (!settings?.lidarrUrl || !settings?.lidarrApiKey) {
                logger.debug(" Lidarr not configured, stopping queue cleaner");
                this.stop();
                return;
            }
            await this.reconcileDownloads();
            const { lidarrUrl, lidarrApiKey } = settings;
            const { removed, items } = await cleanStuckDownloads(
                lidarrUrl,
                lidarrApiKey,
            );
            if (removed > 0) {
                this.recordActivity(
                    removed,
                    `Removed ${removed} stuck download(s)`,
                );
                for (const title of items.slice(0, LIDARR_PAGE_SIZE))
                    await recordRetry(title);
            }
            const recovered = await this.recoverRecentImports(
                lidarrUrl,
                lidarrApiKey,
            );
            await this.checkActivity(removed, recovered);
        } catch (error) {
            logger.error(" Queue cleanup error:", error);
        }
        if (this.isRunning) {
            this.timeoutId = setTimeout(
                () => this.runCleanup(),
                this.checkInterval,
            );
        }
    }

    /** Match active downloads against local albums with at least one track. */
    async reconcileWithLocalLibrary(): Promise<{ reconciled: number }> {
        const candidates = await loadLocalCandidates();
        if (candidates.length === 0) return { reconciled: 0 };
        const albums = await withPrismaRetry(
            "reconcileWithLocalLibrary.album.findMany.localAlbums",
            () =>
                prisma.album.findMany({
                    where: { tracks: { some: {} } },
                    select: { title: true, artist: { select: { name: true } } },
                }),
        );
        const matches = localAlbumMatcher(albums, await this.getMatchAlbum());
        const ids = candidates
            .filter((job) => matches(job.artistName, job.albumTitle))
            .map((job) => job.id);
        const completed = await completeWithRetry(
            "reconcileWithLocalLibrary.downloadJob.updateMany.complete",
            ids,
        );
        await this.checkCompletedBatches(completed);
        return { reconciled: completed.length };
    }

    /**
     * Get current status (for debugging/monitoring)
     */
    getStatus() {
        return {
            isRunning: this.isRunning,
            emptyQueueChecks: this.emptyQueueChecks,
            nextCheckIn: this.isRunning
                ? `${this.checkInterval / 1000}s`
                : "stopped",
        };
    }
}

/** Shared owner of queue recovery and local library reconciliation. */
export const queueCleaner = new QueueCleanerService();
