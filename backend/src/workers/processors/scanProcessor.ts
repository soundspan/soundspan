import { Job } from "bull";
import type { Prisma, Artist } from "@prisma/client";
import { toErrorMessage } from "../../utils/errors";
import { logger, type Logger } from "../../utils/logger";
import { MusicScannerService } from "../../services/musicScanner";
import { config } from "../../config";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    completeActiveDownloads,
} from "../../services/downloadJobStatus";
import { reconcilableSource } from "../../services/download/providerOwnership";
import { asPlainObject } from "../../utils/plainObject";
import {
    loadActiveLocalTrackCounts,
    reconcileDownloadJobsWithScan,
} from "./scanReconcileQuery";
import * as path from "path";

const log = logger.child("ScanProcessor");

/** Trigger and optional reconciliation targets for a library scan. */
export interface ScanJobData {
    userId: string | null;
    musicPath?: string; // Optional: use custom path or default from config
    albumMbid?: string; // Optional: if scan triggered by download completion
    artistMbid?: string; // Optional: if scan triggered by download completion
    source?: string; // Optional: source of scan (e.g., "lidarr-webhook", "discover-weekly-completion", "spotify-import")
    downloadId?: string; // Soundspan job ID from a webhook or legacy Lidarr transfer ID
    discoveryBatchId?: string; // Optional: Discovery Weekly batch ID
    spotifyImportJobId?: string; // Optional: Spotify Import job ID
    paths?: string[]; // Optional: scan only these 1 to 100 files, relative to the music path
    intoLibrary?: boolean; // Optional: file the named files in library albums, never as discoveries
}

/** File counts and errors returned by the library scanner. */
export interface ScanJobResult {
    tracksAdded: number;
    tracksUpdated: number;
    tracksRemoved: number;
    errors: Array<{ file: string; error: string }>;
    duration: number;
}

interface AlbumCompletionJob {
    id: string;
    metadata: unknown;
}

function expectedTracksFrom(metadata: unknown): number | null {
    const expectedTracks = asPlainObject(metadata).expectedTracks;
    return typeof expectedTracks === "number" &&
        Number.isSafeInteger(expectedTracks) &&
        expectedTracks > 0
        ? expectedTracks
        : null;
}

async function eligibleAlbumJobIds(
    jobs: AlbumCompletionJob[],
    albumId: string | undefined,
): Promise<string[]> {
    const expectedTracks = jobs.map((job) => ({
        id: job.id,
        count: expectedTracksFrom(job.metadata),
    }));
    if (expectedTracks.every((job) => job.count === null)) {
        return expectedTracks.map((job) => job.id);
    }
    if (!albumId) {
        return expectedTracks.flatMap((job) =>
            job.count === null ? [job.id] : [],
        );
    }
    const counts = await loadActiveLocalTrackCounts([albumId]);
    const activeLocalTracks = counts.get(albumId) ?? 0;
    return expectedTracks.flatMap((job) =>
        job.count === null || activeLocalTracks >= job.count ? [job.id] : [],
    );
}

async function completeAlbumJobs(
    matchWhere: Prisma.DownloadJobWhereInput,
    albumId: string | undefined,
): Promise<{ count: number }> {
    const { prisma } = await import("../../utils/db");
    const jobs = await prisma.downloadJob.findMany({
        where: {
            ...matchWhere,
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            ...reconcilableSource(),
        },
        select: { id: true, metadata: true },
    });
    const eligibleIds = await eligibleAlbumJobIds(jobs, albumId);
    const completed = await completeActiveDownloads(eligibleIds);
    return { count: completed.length };
}

async function enrichArtist(artist: Artist | null | undefined, jobLog: Logger) {
    if (artist?.enrichmentStatus !== "pending") return;
    try {
        const { enrichSimilarArtist } = await import("../artistEnrichment");
        enrichSimilarArtist(artist).catch((err: unknown) =>
            jobLog.error(`Enrichment failed for ${artist.name}:`, err),
        );
    } catch (error) {
        jobLog.error("  Failed to trigger enrichment:", error);
    }
}

async function finishArtist(artistMbid: string, jobLog: Logger) {
    const { prisma } = await import("../../utils/db");
    const changed = await prisma.downloadJob.updateMany({
        where: {
            targetMbid: artistMbid,
            type: "artist",
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            ...reconcilableSource(),
        },
        data: { status: "completed", completedAt: new Date() },
    });
    jobLog.debug(
        `Marked ${changed.count} artist downloads as completed: ${artistMbid}`,
    );
    try {
        const artist = await prisma.artist.findUnique({
            where: { mbid: artistMbid },
        });
        await enrichArtist(artist, jobLog);
    } catch (error) {
        jobLog.error("  Failed to trigger enrichment:", error);
    }
}

async function finishScannedAlbum(
    albumMbid: string,
    album: { id: string; title: string; artist: { name: string } } | null,
    jobLog: Logger,
) {
    const byMbid = await completeAlbumJobs(
        { targetMbid: albumMbid, type: "album" },
        album?.id,
    );
    if (byMbid.count > 0 || !album) return;
    const byName = await completeAlbumJobs(
        {
            type: "album",
            metadata: { path: ["albumTitle"], equals: album.title },
        },
        album.id,
    );
    if (!byName.count)
        jobLog.debug(
            `  No pending downloads found for: ${album.artist.name} - ${album.title}`,
        );
}

async function reconcileLidarrScan(data: ScanJobData, jobLog: Logger) {
    const { source, albumMbid, artistMbid, downloadId } = data;
    if (
        !source?.startsWith("lidarr-") ||
        !(albumMbid || artistMbid || downloadId)
    )
        return;
    const { prisma } = await import("../../utils/db");
    const album = albumMbid
        ? await prisma.album.findFirst({
              where: { rgMbid: albumMbid },
              include: { artist: true },
          })
        : null;
    if (artistMbid) await finishArtist(artistMbid, jobLog);

    // The webhook passes the completed Soundspan job id. A delayed scan must
    // not bind that import to a newer job for the same album. Legacy scans
    // can carry the Lidarr transfer id instead.
    const origin = downloadId
        ? await prisma.downloadJob.findUnique({
              where: { id: downloadId },
              select: { id: true },
          })
        : null;
    if (!origin && albumMbid)
        await finishScannedAlbum(albumMbid, album, jobLog);
    await enrichArtist(album?.artist, jobLog);
    if (!origin && downloadId) {
        const linked = await completeAlbumJobs(
            { lidarrRef: downloadId },
            album?.id,
        );
        jobLog.debug(
            `Linked Lidarr download ${downloadId} to ${linked.count} job(s)`,
        );
    }
}

async function finishPlaylists(
    { source, discoveryBatchId, spotifyImportJobId }: ScanJobData,
    jobLog: Logger,
) {
    // If this scan was for Discovery Weekly, build the final playlist
    if (source === "discover-weekly-completion" && discoveryBatchId) {
        jobLog.debug(
            ` Building Discovery Weekly playlist for batch ${discoveryBatchId}...`,
        );
        try {
            const { discoverWeeklyService } =
                await import("../../services/discoverWeekly");
            await discoverWeeklyService.buildFinalPlaylist(discoveryBatchId);
            jobLog.debug(`Discovery Weekly playlist complete!`);
        } catch (error) {
            jobLog.error(
                ` Failed to build Discovery playlist:`,
                toErrorMessage(error),
            );
        }
    }

    // If this scan was for Spotify Import, build the final playlist
    if (source === "spotify-import" && spotifyImportJobId) {
        jobLog.debug(
            ` Building Spotify Import playlist for job ${spotifyImportJobId}...`,
        );
        try {
            const { spotifyImportService } =
                await import("../../services/spotifyImport");
            await spotifyImportService.buildPlaylistAfterScan(
                spotifyImportJobId,
            );
            jobLog.debug(`Spotify Import playlist complete!`);
        } catch (error) {
            jobLog.error(
                ` Failed to build Spotify Import playlist:`,
                toErrorMessage(error),
            );
        }
    }
}

async function reconcileScannedDownloads(
    result: ScanJobResult,
    jobLog: Logger,
) {
    if (result.tracksAdded > 0) {
        jobLog.debug(
            `Reconciling download jobs with ${result.tracksAdded} newly scanned tracks...`,
        );
        try {
            const reconciledJobs = await reconcileDownloadJobsWithScan();
            if (reconciledJobs > 0) {
                jobLog.debug(
                    `✓ Reconciled ${reconciledJobs} download job(s) with scanned albums`,
                );
            }
        } catch (error) {
            jobLog.error(
                `Failed to reconcile download jobs:`,
                toErrorMessage(error),
            );
        }
    }
}

async function notifyManualScan(
    { userId, source }: ScanJobData,
    result: ScanJobResult,
    jobLog: Logger,
) {
    // Send notification for manual scans (not background/webhook scans)
    if (!source && userId && userId !== "system") {
        try {
            const { notificationService } =
                await import("../../services/notificationService");
            await notificationService.notifySystem(
                userId,
                "Library Scan Complete",
                `Added ${result.tracksAdded} tracks, updated ${result.tracksUpdated}, removed ${result.tracksRemoved}`,
            );
        } catch (error) {
            jobLog.error(`Failed to send notification:`, error);
        }
    }
}

async function reconcilePendingTracks(
    userId: ScanJobData["userId"],
    jobLog: Logger,
) {
    try {
        jobLog.debug(`Checking for pending playlist tracks to reconcile...`);
        const { spotifyImportService } =
            await import("../../services/spotifyImport");
        const reconcileResult =
            await spotifyImportService.reconcilePendingTracks();
        if (reconcileResult.tracksAdded > 0) {
            jobLog.debug(
                `✓ Reconciled ${reconcileResult.tracksAdded} pending tracks to ${reconcileResult.playlistsUpdated} playlists`,
            );

            // Send notification about reconciled tracks
            if (userId && userId !== "system") {
                try {
                    const { notificationService } =
                        await import("../../services/notificationService");
                    await notificationService.notifySystem(
                        userId,
                        "Playlist Tracks Matched",
                        `${reconcileResult.tracksAdded} previously unmatched tracks were added to your playlists`,
                    );
                } catch (notifyError) {
                    jobLog.error(
                        `Failed to send reconcile notification:`,
                        notifyError,
                    );
                }
            }
        } else {
            jobLog.debug(`No pending tracks to reconcile`);
        }
    } catch (error) {
        jobLog.error(`Failed to reconcile pending tracks:`, error);
    }
}

async function reconcileDiscovery(jobLog: Logger) {
    try {
        jobLog.debug(`Checking for Discovery Weekly tracks to reconcile...`);
        const { discoverWeeklyService } =
            await import("../../services/discoverWeekly");
        const discoverResult =
            await discoverWeeklyService.reconcileDiscoveryTracks();
        if (discoverResult.tracksAdded > 0) {
            jobLog.info(
                `Discovery Weekly reconciliation: ${discoverResult.tracksAdded} tracks added across ${discoverResult.batchesChecked} batches`,
            );
        }
    } catch (error) {
        jobLog.error("Discovery Weekly reconciliation failed:", error);
    }
}

async function reconcileMappings(jobLog: Logger) {
    try {
        const { trackReconciliationService } =
            await import("../../services/trackReconciliation");
        const mappingResult = await trackReconciliationService.reconcile();
        if (mappingResult.linked > 0) {
            jobLog.info(
                `TrackMapping reconciliation: ${mappingResult.linked} remote mappings linked to local tracks`,
            );
        }
    } catch (error) {
        jobLog.error(`TrackMapping reconciliation failed:`, error);
    }
}

async function enrichMoodTags(result: ScanJobResult, jobLog: Logger) {
    // Trigger mood tag collection for new tracks whose artists are already enriched
    // This ensures Last.fm mood tags are collected immediately after scan, not waiting 30s for background worker
    if (result.tracksAdded > 0) {
        try {
            jobLog.debug(`Checking for tracks needing mood tag enrichment...`);
            const { prisma } = await import("../../utils/db");

            // Count new tracks that need mood tags
            // Note: We don't filter by artist enrichmentStatus here because
            // triggerEnrichmentNow() runs runEnrichmentCycle() which handles
            // artist enrichment first (Step 1), then track tags (Step 2)
            const tracksNeedingTags = await prisma.track.count({
                where: {
                    OR: [
                        { lastfmTags: { isEmpty: true } },
                        { lastfmTags: { equals: null } },
                    ],
                },
            });

            if (tracksNeedingTags > 0) {
                jobLog.debug(
                    `Found ${tracksNeedingTags} tracks needing mood tags, triggering enrichment...`,
                );

                // Trigger immediate enrichment cycle (non-blocking)
                const { triggerEnrichmentNow } =
                    await import("../unifiedEnrichment");
                triggerEnrichmentNow()
                    .then((result) => {
                        if (result.tracks > 0) {
                            jobLog.debug(
                                `Mood tag enrichment completed: ${result.tracks} tracks enriched`,
                            );
                        }
                    })
                    .catch((err) => {
                        jobLog.error(`Mood tag enrichment failed:`, err);
                    });
            } else {
                jobLog.debug(`No tracks need immediate mood tag enrichment`);
            }
        } catch (error) {
            jobLog.error(`Failed to check for mood tag enrichment:`, error);
        }
    }
}

function createScanner(job: Job<ScanJobData>, jobLog: Logger) {
    // Prepare cover cache path (store alongside transcode cache)
    const coverCachePath = path.join(
        config.music.transcodeCachePath,
        "../covers",
    );

    // Create scanner with progress callback and cover cache path
    return new MusicScannerService((progress) => {
        // Calculate percentage (filesScanned / filesTotal * 100)
        const percent = Math.floor(
            (progress.filesScanned / progress.filesTotal) * 100,
        );
        job.progress(percent).catch((err) =>
            jobLog.error(`Failed to update job progress:`, err),
        );
    }, coverCachePath);
}

async function finishScan(
    data: ScanJobData,
    result: ScanJobResult,
    jobLog: Logger,
) {
    await reconcileLidarrScan(data, jobLog);
    await finishPlaylists(data, jobLog);
    await reconcileScannedDownloads(result, jobLog);
    await notifyManualScan(data, result, jobLog);
    if (result.tracksAdded > 0 || !data.source) {
        await reconcilePendingTracks(data.userId, jobLog);
        await reconcileDiscovery(jobLog);
        await reconcileMappings(jobLog);
    }
    await enrichMoodTags(result, jobLog);
}

/** Scan a library and reconcile the completed scan with its trigger. */
export async function processScan(
    job: Job<ScanJobData>,
): Promise<ScanJobResult> {
    const jobLog = log.child(`Job ${job.id}`);
    const scanPath = job.data.musicPath || config.music.musicPath;
    jobLog.debug("Starting library scan", {
        source: job.data.source,
        userId: job.data.userId,
    });
    await job.progress(0);
    const scanner = createScanner(job, jobLog);
    try {
        // An invalid or empty list throws. It never becomes a full scan.
        const result =
            job.data.paths === undefined
                ? await scanner.scanLibrary(scanPath)
                : await scanner.scanKnownFiles(scanPath, job.data.paths, {
                      intoLibrary: job.data.intoLibrary === true,
                  });
        await job.progress(100);
        jobLog.debug(
            `Scan complete: +${result.tracksAdded} ~${result.tracksUpdated} -${result.tracksRemoved}`,
        );
        await finishScan(job.data, result, jobLog);
        return result;
    } catch (error) {
        jobLog.error("Scan failed:", error);
        throw error;
    }
}
