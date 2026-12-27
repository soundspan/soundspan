import { prisma } from "../utils/db";
import { logger as rootLogger } from "../utils/logger";
import { withPrismaRetry } from "../utils/prismaRetry";
import { yieldToEventLoop } from "../utils/async";
import { resolveDownloadJobMetadata } from "../utils/downloadJobMetadata";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    completeActiveDownloads,
} from "../services/downloadJobStatus";

const logger = rootLogger.child("QueueCleaner");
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

class QueueCleanerService {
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
}

/** Completes active downloads whose album is in the local library. */
export const queueCleaner = new QueueCleanerService();
