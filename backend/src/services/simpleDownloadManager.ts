/**
 * Simple Download Manager (Refactored)
 *
 * Stateless download service that uses the database as the single source of truth.
 * Handles album downloads with automatic retry, blocklisting, and completion tracking.
 * No in-memory state - survives server restarts.
 */

import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import { type DownloadJob, Prisma, PrismaClient } from "@prisma/client";
import {
    lidarrService,
    AcquisitionError,
    AcquisitionErrorType,
    ReconciliationSnapshot,
} from "./lidarr";
import { resolveDownloadArtistMbid } from "./downloadArtistMbid";
import { getSystemSettings } from "../utils/systemSettings";
import { config } from "../config";
import * as crypto from "crypto";
import {
    failDownloadJob,
    patchDownloadJobMetadata,
    updateTrackedJob,
} from "./downloadJobStatus";
import { asPlainObject } from "../utils/plainObject";
import { toErrorMessage } from "../utils/errors";
import {
    tryNextAlbumFromArtist as executeAlbumRetry,
    type AlbumRetryResult,
    type RetryJob,
} from "./download/albumRetryStrategy";
import { namedDownload } from "./download/albumIdentity";
import { DownloadJobEvents } from "./download/downloadJobEvents";
import {
    recordLidarrGrab,
    recordLidarrCompletion,
    recordLidarrFailure,
} from "./download/lidarrWebhookJobs";
import { registerDownloadJobNotificationSubscriber } from "./download/downloadJobNotificationSubscriber";
import { markStaleJobsAsFailed as sweepStaleDownloadJobs } from "./download/staleDownloadSweeper";
import {
    reconcileWithLidarr,
    syncWithLidarrQueue,
} from "./download/lidarrQueueReconciler";

const MAX_TRANSACTION_ATTEMPTS = 3;

// Type for transactional prisma client
type TransactionClient = Omit<
    PrismaClient,
    "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;

// Generate a UUID v4 without external dependency
function generateCorrelationId(): string {
    return crypto.randomUUID();
}

class SimpleDownloadManager {
    private readonly DEFAULT_MAX_ATTEMPTS = 3;

    constructor(private readonly downloadJobEvents: DownloadJobEvents) {}

    /**
     * Get max retry attempts from user's discover config, fallback to default
     */
    private async getMaxAttempts(userId: string): Promise<number> {
        try {
            const config = await prisma.userDiscoverConfig.findUnique({
                where: { userId },
            });
            return config?.maxRetryAttempts || this.DEFAULT_MAX_ATTEMPTS;
        } catch {
            return this.DEFAULT_MAX_ATTEMPTS;
        }
    }

    /**
     * Transaction wrapper with retry logic for serialization conflicts
     */
    private async withTransaction<T>(
        operation: (tx: TransactionClient) => Promise<T>,
        options?: { logPrefix?: string },
    ): Promise<T> {
        const logPrefix = options?.logPrefix ?? "[TX]";
        for (let attempt = 1; attempt < MAX_TRANSACTION_ATTEMPTS; attempt++) {
            try {
                return await this.runTransaction(operation);
            } catch (error) {
                if (!this.isSerializationFailure(error)) throw error;
                const delay = Math.pow(2, attempt) * 100;
                logger.debug(
                    `${logPrefix} Serialization conflict, retry ${attempt}/${MAX_TRANSACTION_ATTEMPTS} after ${delay}ms`,
                );
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
        return this.runTransaction(operation);
    }

    private isSerializationFailure(error: unknown): boolean {
        if (!error || typeof error !== "object") return false;
        if ("code" in error && error.code === "P2034") return true;
        if (!("message" in error) || typeof error.message !== "string")
            return false;
        return (
            error.message.includes("could not serialize") ||
            error.message.includes("deadlock")
        );
    }

    private runTransaction<T>(
        operation: (tx: TransactionClient) => Promise<T>,
    ): Promise<T> {
        return prisma.$transaction(operation, {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            maxWait: 5000,
            timeout: 10000,
        });
    }

    /**
     * Recovery path for onDownloadGrabbed when a concurrent duplicate Grab
     * webhook (the same Lidarr download delivered/retried twice, or a race
     * with the queue-cleaner reconciler) loses the partial-unique-index race
     * on targetMbid (`DownloadJob_targetMbid_active_unique`, migration
     * `20260118000000_add_partial_unique_index_active_downloads`) at either
     * the matched-job update or the tracking-job create inside
     * onDownloadGrabbed's transaction.
     *
     * Placement note: both writes happen inside the SAME withTransaction
     * callback, so by the time this runs, Prisma's interactive $transaction
     * has already rolled the transaction back and rethrown (that's how a
     * callback rejection is handled). The `tx` client from that callback is
     * dead — re-querying with it here would fail with "current transaction
     * is aborted, commands ignored until end of transaction block". This
     * method is wired via `.catch()` on the *outside* of the withTransaction
     * call (see below) specifically so the re-find runs against the plain
     * `prisma` singleton, which opens its own fresh implicit
     * transaction/connection, unaffected by the aborted one.
     */
    private async recoverFromGrabRaceError(
        error: any,
        downloadId: string,
    ): Promise<{ matched: boolean; jobId?: string }> {
        if (error?.code !== "P2002") {
            throw error;
        }

        logger.debug(
            `[GRAB-TX] P2002 on grab for downloadId=${downloadId}; re-finding the winning job`,
        );

        // Both the matched-update and the tracking-job create write
        // lidarrRef + metadata.downloadId together on success (see Step 4
        // above), so whichever concurrent call won the race is findable by
        // either signal. Prefer the indexed lidarrRef column; keep the
        // JSON-path metadata check as a fallback for the same reason Step 1's
        // idempotency check uses it.
        const winner = await prisma.downloadJob.findFirst({
            where: {
                OR: [
                    { lidarrRef: downloadId },
                    { metadata: { path: ["downloadId"], equals: downloadId } },
                ],
            },
        });

        if (winner) {
            logger.debug(
                `[GRAB-TX] Duplicate grab resolved to existing job: ${winner.id}`,
            );
            return { matched: true, jobId: winner.id };
        }

        // Truthful, non-throwing fallback: we couldn't identify the winner
        // (e.g. a different downloadId raced on the same targetMbid, which is
        // outside this recipe's scope), but a real active row exists
        // somewhere under the partial-unique constraint. Preserve the
        // existing "can't determine, don't fabricate a match" contract shape
        // rather than inventing a new resolution path.
        logger.warn(
            `[DownloadManager] P2002 on grab but no winning job found for downloadId=${downloadId}`,
        );
        return { matched: false };
    }

    /**
     * Start a new download
     * Returns the correlation ID for webhook matching
     * @param isDiscovery - If true, tags the artist in Lidarr for discovery cleanup
     */
    async startDownload(
        jobId: string,
        artistName: string,
        albumTitle: string,
        albumMbid: string,
        userId: string,
        isDiscovery: boolean = false,
        providedArtistMbid?: string,
    ): Promise<{
        success: boolean;
        correlationId?: string;
        error?: string;
        errorType?: AcquisitionErrorType;
        isRecoverable?: boolean;
    }> {
        logger.debug(
            `\n Starting download: ${artistName} - ${albumTitle}${
                isDiscovery ? " (discovery)" : ""
            }`,
        );
        logger.debug(`   Job ID: ${jobId}`);
        logger.debug(`   Album MBID: ${albumMbid}`);

        // Generate correlation ID for webhook matching
        const correlationId = generateCorrelationId();

        try {
            // Get music path from settings with fallback to config
            const settings = await getSystemSettings();
            const musicPath = settings?.musicPath || config.music.musicPath;

            const artistMbid = await resolveDownloadArtistMbid(
                albumMbid,
                providedArtistMbid,
            );

            // Add album to Lidarr (with discovery tag if this is a discovery download)
            const result = await lidarrService.addAlbum(
                albumMbid,
                artistName,
                albumTitle,
                musicPath,
                artistMbid,
                isDiscovery,
            );

            if (!result) {
                throw new Error(
                    "Failed to add album to Lidarr - album not found",
                );
            }

            logger.debug(`   Album queued in Lidarr (ID: ${result.id})`);

            // Lidarr may have matched by name and returned a different MBID
            const actualLidarrMbid = result.foreignAlbumId;
            if (actualLidarrMbid && actualLidarrMbid !== albumMbid) {
                logger.debug(
                    `   MBID mismatch - original: ${albumMbid}, Lidarr: ${actualLidarrMbid}`,
                );
            }

            // Update job with all tracking information
            // IMPORTANT: Preserve existing metadata (especially tier/similarity from discovery jobs)
            const now = new Date();
            await patchDownloadJobMetadata(
                jobId,
                (current) => {
                    const lidarrAttempts =
                        ((current.lidarrAttempts as number) || 0) + 1;
                    return {
                        ...current,
                        albumTitle,
                        artistName,
                        artistMbid,
                        albumMbid,
                        lidarrMbid: actualLidarrMbid,
                        // Discovery may delete only files of such an album.
                        ...(result.wasEmpty && {
                            emptyLidarrAlbumId: result.id,
                        }),
                        downloadType: current.downloadType || "library",
                        startedAt: now.toISOString(),
                        currentSource: "lidarr" as const,
                        lidarrAttempts,
                        statusText: `Lidarr #${lidarrAttempts}`,
                    };
                },
                {
                    correlationId, // Unique ID for webhook matching
                    status: "processing",
                    startedAt: now, // For timeout tracking (if field exists)
                    lidarrAlbumId: result.id, // Store Lidarr album ID for retry/cleanup
                    artistMbid: artistMbid, // Store artist MBID for same-artist fallback
                    attempts: 1,
                },
            );

            logger.debug(
                `   Download started with correlation ID: ${correlationId}`,
            );
            return { success: true, correlationId };
        } catch (error: any) {
            logger.error(`   Failed to start download:`, error.message);

            // Extract error properties if this is an AcquisitionError
            const errorType =
                error instanceof AcquisitionError ? error.type : undefined;
            const isRecoverable =
                error instanceof AcquisitionError
                    ? error.isRecoverable
                    : undefined;

            // Get the job to check if it's a discovery job
            const job = await prisma.downloadJob.findUnique({
                where: { id: jobId },
            });
            const existingMetadata = asPlainObject(job?.metadata);

            // Handle "No releases available" error - immediate failure
            if (error.message?.includes("No releases available")) {
                logger.debug(
                    `   No sources found - handling immediate failure`,
                );

                // For discovery jobs, skip same-artist fallback
                if (job?.discoveryBatchId) {
                    logger.debug(
                        `   Discovery job - skipping same-artist fallback (diversity enforced)`,
                    );
                } else if (job && !job.discoveryBatchId) {
                    // For library downloads, try same-artist fallback
                    logger.debug(
                        `   Library download - trying same-artist fallback...`,
                    );

                    const artistMbid =
                        job.artistMbid || existingMetadata.artistMbid;

                    if (artistMbid) {
                        const fallbackResult =
                            await this.tryNextAlbumFromArtist(
                                { ...job, metadata: existingMetadata },
                                "No sources available",
                            );

                        if (fallbackResult.retried && fallbackResult.jobId) {
                            return { success: true };
                        }
                    }
                }

                // Mark as failed with proper status text
                await patchDownloadJobMetadata(
                    jobId,
                    {
                        statusText: "No sources available",
                        failedAt: new Date().toISOString(),
                    },
                    {
                        correlationId,
                        status: "failed",
                        error: error.message,
                        completedAt: new Date(),
                    },
                );

                // Check batch completion for discovery jobs
                if (job?.discoveryBatchId) {
                    const { discoverWeeklyService } =
                        await import("./discoverWeekly");
                    await discoverWeeklyService.checkBatchCompletion(
                        job.discoveryBatchId,
                    );
                }

                return {
                    success: false,
                    error: error.message,
                    errorType,
                    isRecoverable,
                };
            }

            // If album wasn't found, try same-artist fallback ONLY for non-discovery jobs
            // Discovery jobs should find NEW artists via the discovery system instead
            if (job && error.message?.includes("album not found")) {
                if (job.discoveryBatchId) {
                    logger.debug(
                        `   Album not found - Discovery job, skipping same-artist fallback`,
                    );
                    logger.debug(
                        `   Discovery system will find a different artist instead`,
                    );
                } else {
                    logger.debug(
                        `   Album not found - trying same-artist fallback...`,
                    );

                    const artistMbid =
                        job.artistMbid || existingMetadata.artistMbid;

                    if (artistMbid) {
                        const fallbackResult =
                            await this.tryNextAlbumFromArtist(
                                { ...job, metadata: existingMetadata },
                                "Album not found in Lidarr",
                            );

                        if (fallbackResult.retried && fallbackResult.jobId) {
                            return { success: true };
                        }
                    }
                }
            }

            // No replacement found - mark as failed
            await patchDownloadJobMetadata(
                jobId,
                {
                    statusText: "Failed to start",
                    failedAt: new Date().toISOString(),
                },
                {
                    correlationId,
                    status: "failed",
                    error: error.message || "Failed to add album to Lidarr",
                    completedAt: new Date(),
                },
            );

            // Check batch completion for discovery jobs
            if (job?.discoveryBatchId) {
                const { discoverWeeklyService } =
                    await import("./discoverWeekly");
                await discoverWeeklyService.checkBatchCompletion(
                    job.discoveryBatchId,
                );
            }

            return {
                success: false,
                error: error.message,
                errorType,
                isRecoverable,
            };
        }
    }

    /**
     * Handle download grabbed event (from webhook)
     * Links the Lidarr downloadId to our job
     *
     * IMPORTANT: One logical album = one job, regardless of MBID.
     * MBIDs can differ between MusicBrainz and Lidarr, but artist+album name is canonical.
     */
    async onDownloadGrabbed(
        downloadId: string,
        albumMbid: string,
        albumTitle: string,
        artistName: string,
        lidarrAlbumId: number,
    ): Promise<{ matched: boolean; jobId?: string }> {
        const event = {
            downloadId,
            albumMbid,
            albumTitle,
            artistName,
            lidarrAlbumId,
        };
        return this.withTransaction(
            (tx) => recordLidarrGrab(tx, event, new Date()),
            { logPrefix: "[GRAB-TX]" },
        ).catch((error: unknown) =>
            this.recoverFromGrabRaceError(error, downloadId),
        );
    }

    /**
     * Handle download complete event (from webhook)
     *
     * IMPORTANT: One logical album = one job. Match by name if MBID doesn't match.
     */
    async onDownloadComplete(
        downloadId: string,
        albumMbid?: string,
        artistName?: string,
        albumTitle?: string,
        lidarrAlbumId?: number,
    ): Promise<{
        jobId?: string;
        batchId?: string;
        downloadBatchId?: string;
        spotifyImportJobId?: string;
    }> {
        const event = {
            downloadId,
            albumMbid,
            artistName,
            albumTitle,
            lidarrAlbumId,
        };
        const { notify, ...result } = await this.withTransaction(
            (tx) => recordLidarrCompletion(tx, event, new Date()),
            { logPrefix: "[COMPLETE-TX]" },
        );
        if (notify && result.jobId && notify.userId) {
            await this.downloadJobEvents.emit("download.completed", {
                jobId: result.jobId,
                ...notify,
            });
            if (result.batchId) {
                const { discoverWeeklyService } =
                    await import("./discoverWeekly");
                await discoverWeeklyService.checkBatchCompletion(
                    result.batchId,
                );
            }
            if (result.spotifyImportJobId) {
                const { spotifyImportService } =
                    await import("./spotifyImport");
                await spotifyImportService.checkImportCompletion(
                    result.spotifyImportJobId,
                );
            }
        }
        return {
            jobId: result.jobId,
            batchId: result.batchId,
            downloadBatchId: result.downloadBatchId,
            spotifyImportJobId: result.spotifyImportJobId,
        };
    }

    /**
     * Handle import failure - LET LIDARR HANDLE RELEASE ITERATION
     *
     * Strategy:
     * 1. Blocklist the failed release with skipRedownload=false (Lidarr searches for alternatives)
     * 2. Track the failure but DON'T limit retries - let Lidarr exhaust all releases
     * 3. Only intervene when Lidarr has NO more releases (detected via stale job timeout)
     * 4. At that point, try a different album from the same artist
     */
    async onImportFailed(
        downloadId: string,
        reason: string,
        albumMbid?: string,
    ): Promise<{ retried: boolean; failed: boolean; jobId?: string }> {
        const result = await this.withTransaction(
            (tx) =>
                recordLidarrFailure(
                    tx,
                    { downloadId, albumMbid },
                    reason,
                    new Date(),
                ),
            { logPrefix: "[FAIL-TX]" },
        );
        if (result.kind === "retry") {
            await this.removeFromLidarrQueue(downloadId);
        }
        if (result.kind === "ignored" || result.kind === "untracked") {
            return { retried: false, failed: false };
        }
        return {
            retried: result.kind === "retry",
            failed: false,
            jobId: result.jobId,
        };
    }

    /** Delegate same-artist fallback policy to its focused strategy. */
    private async tryNextAlbumFromArtist(
        job: RetryJob,
        reason: string,
        staleSnapshot?: DownloadJob,
    ): Promise<AlbumRetryResult> {
        return executeAlbumRetry(job, reason, {
            staleSnapshot,
            markJobExhausted: (retryJob, retryReason) =>
                this.markJobExhausted(retryJob, retryReason, staleSnapshot),
            startDownload: (...args) => this.startDownload(...args),
        });
    }

    private async persistExhaustion(
        job: RetryJob,
        reason: string,
        snapshot?: DownloadJob,
    ): Promise<boolean> {
        // The retry policy supplies a code-owned reason, never a provider exception.
        const failureMessage = `All releases and albums exhausted: ${reason}`;
        if (snapshot)
            return updateTrackedJob(
                snapshot,
                {},
                {
                    status: "failed",
                    error: failureMessage,
                    completedAt: new Date(),
                },
            );
        await failDownloadJob(job.id, failureMessage);
        return true;
    }

    private async markJobExhausted(
        job: RetryJob,
        reason: string,
        staleSnapshot?: DownloadJob,
    ): Promise<AlbumRetryResult> {
        // The sweeper already checks for a completed duplicate before searching.
        if (!staleSnapshot && (await this.mergeDuplicate(job)))
            return { retried: false, failed: false, jobId: job.id };
        if (!(await this.persistExhaustion(job, reason, staleSnapshot)))
            return { retried: false, failed: false };
        if (job.discoveryBatchId) {
            const { discoverWeeklyService } = await import("./discoverWeekly");
            await discoverWeeklyService.checkBatchCompletion(
                job.discoveryBatchId,
            );
        }
        await this.downloadJobEvents.emit("download.exhausted", {
            jobId: job.id,
            userId: job.userId,
            subject: job.subject,
            reason,
        });
        return { retried: false, failed: true, jobId: job.id };
    }

    private async mergeDuplicate(job: RetryJob): Promise<boolean> {
        const duplicate = await namedDownload(prisma, job.metadata, {
            id: { not: job.id },
            status: "completed",
        });
        if (!duplicate) return false;
        await patchDownloadJobMetadata(
            job.id,
            { mergedWithJob: duplicate.id },
            { status: "completed", completedAt: new Date(), error: null },
        );
        return true;
    }

    /** Preserve the cleanup worker's public seam. */
    async markStaleJobsAsFailed(
        existingSnapshot?: ReconciliationSnapshot,
    ): Promise<number> {
        return sweepStaleDownloadJobs(existingSnapshot, {
            events: this.downloadJobEvents,
            blocklistAndRetry: (downloadId) =>
                this.blocklistAndRetry(downloadId),
            tryNextAlbumFromArtist: (job, reason) =>
                this.tryNextAlbumFromArtist(job, reason, job),
        });
    }

    /**
     * Blocklist a failed release and let Lidarr search for alternatives
     * skipRedownload=false tells Lidarr to automatically search for another release
     */
    private async blocklistAndRetry(downloadId: string): Promise<void> {
        try {
            await lidarrService.blocklistAndRemove(downloadId, false);
        } catch (error: unknown) {
            logger.error(`   Blocklist/retry failed:`, toErrorMessage(error));
        }
    }

    /** Remove a failed download from Lidarr's queue, which searches again. */
    private async removeFromLidarrQueue(downloadId: string) {
        try {
            await lidarrService.blocklistAndRemove(downloadId, false);
        } catch (error: unknown) {
            logger.error(
                `   Failed to remove from Lidarr queue:`,
                toErrorMessage(error),
            );
        }
    }

    /**
     * Clear failed/stuck Lidarr queue items and trigger new album searches.
     * The shared Lidarr client bounds DELETE concurrency.
     */
    async clearLidarrQueue(
        signal?: AbortSignal,
    ): Promise<{ removed: number; errors: string[] }> {
        return lidarrService.clearFailedQueue(signal);
    }

    /**
     * Get statistics about current downloads
     */
    async getStats(): Promise<{
        pending: number;
        processing: number;
        completed: number;
        failed: number;
    }> {
        const [pending, processing, completed, failed] = await Promise.all([
            prisma.downloadJob.count({ where: { status: "pending" } }),
            prisma.downloadJob.count({ where: { status: "processing" } }),
            prisma.downloadJob.count({ where: { status: "completed" } }),
            prisma.downloadJob.count({ where: { status: "failed" } }),
        ]);

        return { pending, processing, completed, failed };
    }

    /** Preserve the reconciliation worker's public seam. */
    async reconcileWithLidarr(
        existingSnapshot?: ReconciliationSnapshot,
    ): Promise<{
        reconciled: number;
        errors: string[];
        snapshot?: ReconciliationSnapshot;
    }> {
        return reconcileWithLidarr(existingSnapshot);
    }

    /** Preserve the queue-sync worker's public seam. */
    async syncWithLidarrQueue(
        existingSnapshot?: ReconciliationSnapshot,
    ): Promise<{ cancelled: number; errors: string[] }> {
        return syncWithLidarrQueue(existingSnapshot);
    }
}

const downloadJobEvents = new DownloadJobEvents();
registerDownloadJobNotificationSubscriber(downloadJobEvents);

// Singleton instance
export const simpleDownloadManager = new SimpleDownloadManager(
    downloadJobEvents,
);
