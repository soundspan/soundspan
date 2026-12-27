import type { DownloadJob } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { sessionLog } from "../../utils/playlistLogger";
import { asPlainObject } from "../../utils/plainObject";
import { yieldToEventLoop } from "../../utils/async";
import { isAlbumDownloadQueueOwned } from "../albumDownloadQueueOwnership";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    trackedJobWhere,
    updateTrackedJob,
} from "../downloadJobStatus";
import { lidarrService, type ReconciliationSnapshot } from "../lidarr";
import { lidarrErrorLogFields } from "../lidarr/lidarrHttpClient";
import type { AlbumRetryResult } from "./albumRetryStrategy";
import type { DownloadJobEvents } from "./downloadJobEvents";
import { namedDownload } from "./albumIdentity";
import { isJobAvailable } from "./lidarrQueueReconciler";
import {
    hasProviderProcessor,
    inlineRetryWhere,
    reconcilableSource,
} from "./providerOwnership";

/** Maximum age for a grabbed download before Lidarr activity is checked. */
export const IMPORT_TIMEOUT_MS = 15 * 60 * 1000;
/** Maximum age for a pending job that never started. */
export const PENDING_TIMEOUT_MS = 10 * 60 * 1000;
/** Maximum age for a processing job that Lidarr never grabbed. */
export const NO_SOURCE_TIMEOUT_MS = 5 * 60 * 1000;

interface StaleJobClassification {
    stalePendingJobs: DownloadJob[];
    staleProcessingJobs: DownloadJob[];
    abandonedRetries: string[];
    jobsToExtend: DownloadJob[];
}

interface StaleDownloadSweeperDependencies {
    events: DownloadJobEvents;
    blocklistAndRetry: (downloadId: string) => Promise<void>;
    tryNextAlbumFromArtist: (
        job: DownloadJob,
        reason: string,
    ) => Promise<AlbumRetryResult>;
}

type DownloadActivityLookup = (
    snapshot: ReconciliationSnapshot,
    downloadId: string,
) => { active: boolean; progress?: number };

// Inline retries have no Bull worker to recover them after a process restart.
// Use the import window. A search plus five peer attempts can outlast the
// shorter no-source timeout even for a single track.
function isAbandonedRetry(
    job: DownloadJob,
    metadata: Record<string, unknown>,
    cutoff: number,
) {
    if (metadata.currentSource !== "soulseek" || metadata.queuedVia)
        return false;
    if (
        job.status !== "processing" ||
        !job.startedAt ||
        job.startedAt.getTime() >= cutoff
    )
        return false;
    return (
        metadata.downloadType === "pending-track-retry" ||
        (metadata.downloadType === "spotify_import" &&
            metadata.retryAttempt === true)
    );
}

function isPendingTimeout(job: DownloadJob, cutoff: number) {
    return (
        !job.startedAt &&
        !isAlbumDownloadQueueOwned(job.metadata) &&
        job.createdAt.getTime() < cutoff
    );
}

/** Classify active jobs against fixed staleness windows. */
export function classifyStaleDownloadJobs(
    activeJobs: DownloadJob[],
    snapshot: ReconciliationSnapshot | undefined,
    now: Date,
    getDownloadActivity: DownloadActivityLookup,
): StaleJobClassification {
    const pendingCutoff = now.getTime() - PENDING_TIMEOUT_MS;
    const noSourceCutoff = now.getTime() - NO_SOURCE_TIMEOUT_MS;
    const importCutoff = now.getTime() - IMPORT_TIMEOUT_MS;
    const stalePendingJobs: DownloadJob[] = [];
    const staleProcessingJobs: DownloadJob[] = [];
    const jobsToExtend: DownloadJob[] = [];
    const abandonedRetries: string[] = [];

    for (const job of activeJobs) {
        const metadata = asPlainObject(job.metadata);
        if (hasProviderProcessor(metadata)) {
            if (isAbandonedRetry(job, metadata, importCutoff))
                abandonedRetries.push(job.id);
            continue;
        }
        const startedAt = getStartedAt(job, metadata);
        if (job.status === "pending") {
            if (isPendingTimeout(job, pendingCutoff))
                stalePendingJobs.push(job);
            continue;
        }
        if (
            metadata.source === "slskd" ||
            metadata.source === "soulseek_direct"
        )
            continue;
        if (!job.lidarrRef && startedAt < noSourceCutoff) {
            staleProcessingJobs.push(job);
            continue;
        }
        if (!job.lidarrRef || !snapshot || startedAt >= importCutoff) continue;
        const activity = getDownloadActivity(snapshot, job.lidarrRef);
        if (activity.active) jobsToExtend.push(job);
        else staleProcessingJobs.push(job);
    }
    return {
        stalePendingJobs,
        staleProcessingJobs,
        jobsToExtend,
        abandonedRetries,
    };
}

async function failAbandonedRetries(ids: string[], now: Date): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await prisma.downloadJob.updateMany({
        where: {
            id: { in: ids },
            ...inlineRetryWhere(),
            startedAt: { lt: new Date(now.getTime() - IMPORT_TIMEOUT_MS) },
        },
        data: {
            status: "failed",
            error: "Download timed out",
            completedAt: now,
        },
    });
    return result.count;
}

function getStartedAt(
    job: DownloadJob,
    metadata: Record<string, unknown>,
): number {
    if (typeof metadata.startedAt !== "string") return job.createdAt.getTime();
    return new Date(metadata.startedAt).getTime();
}

async function failStalePendingJobs(jobs: DownloadJob[]) {
    if (jobs.length === 0) return [];
    logger.debug(
        `\n⏰ Found ${jobs.length} stuck PENDING jobs (never started)`,
    );
    sessionLog("CLEANUP", `Found ${jobs.length} stuck PENDING jobs`);
    return prisma.downloadJob.updateManyAndReturn({
        select: { discoveryBatchId: true },
        where: {
            id: { in: jobs.map(({ id }) => id) },
            status: "pending",
            startedAt: null,
            ...reconcilableSource(),
        },
        data: {
            status: "failed",
            error: "Download never started - timed out",
            completedAt: new Date(),
        },
    });
}

async function checkDiscoveryBatches(batchIds: Set<string>): Promise<void> {
    if (batchIds.size === 0) return;
    const { discoverWeeklyService } = await import("../discoverWeekly");
    for (const batchId of batchIds) {
        await discoverWeeklyService.checkBatchCompletion(batchId);
        await yieldToEventLoop();
    }
}

async function extendActiveJobs(jobs: DownloadJob[]): Promise<void> {
    for (const job of jobs) {
        await updateTrackedJob(job, {
            startedAt: new Date().toISOString(),
            extendedTimeout: true,
        });
    }
    if (jobs.length > 0) await yieldToEventLoop();
}

async function mergeCompletedDuplicate(
    job: DownloadJob,
    metadata: Record<string, unknown>,
): Promise<boolean | undefined> {
    const duplicate = await namedDownload(prisma, metadata, {
        id: { not: job.id },
        status: "completed",
    });
    if (!duplicate) return;
    return updateTrackedJob(
        job,
        { mergedWithJob: duplicate.id },
        { status: "completed", completedAt: new Date(), error: null },
    );
}

async function policyExtendedTimeout(
    job: DownloadJob,
    events: DownloadJobEvents,
): Promise<boolean | undefined> {
    const results = await events.emit("download.timedOut", {
        jobId: job.id,
        subject: job.subject,
    });
    if (!results.some(({ timeoutExtended }) => timeoutExtended)) return;
    return updateTrackedJob(job, {
        startedAt: new Date().toISOString(),
        timeoutExtendedByPolicy: true,
    });
}

async function retryStaleJob(
    job: DownloadJob,
    reason: string,
    dependencies: StaleDownloadSweeperDependencies,
): Promise<boolean> {
    try {
        const result = await dependencies.tryNextAlbumFromArtist(job, reason);
        return Boolean(result.jobId);
    } catch (error) {
        logger.error(
            "Same-artist fallback error:",
            lidarrErrorLogFields(error),
        );
        return false;
    }
}

async function processStaleJob(
    job: DownloadJob,
    dependencies: StaleDownloadSweeperDependencies,
): Promise<boolean> {
    const extended = await policyExtendedTimeout(job, dependencies.events);
    if (extended !== undefined) return extended;
    const metadata = asPlainObject(job.metadata);
    const merged = await mergeCompletedDuplicate(job, metadata);
    if (merged !== undefined) return merged;
    const error = job.lidarrRef
        ? `Import failed - download stuck for ${IMPORT_TIMEOUT_MS / 60000} minutes`
        : "No sources found - no indexer results";
    const blocklist = job.lidarrAlbumId && job.lidarrRef;
    const fallback =
        !job.discoveryBatchId && (job.artistMbid || metadata.artistMbid);
    if (blocklist || fallback) {
        const current = await prisma.downloadJob.count({
            where: trackedJobWhere(job),
        });
        if (current !== 1) return false;
        if (blocklist) await dependencies.blocklistAndRetry(blocklist);
        if (fallback && (await retryStaleJob(job, error, dependencies)))
            return true;
    }
    return updateTrackedJob(
        job,
        {},
        { status: "failed", error, completedAt: new Date() },
    );
}

async function finishStaleJobs(
    jobs: DownloadJob[],
    dependencies: StaleDownloadSweeperDependencies,
): Promise<number> {
    const batchIds = new Set<string>();
    let changed = 0;
    for (const job of jobs) {
        if (!(await processStaleJob(job, dependencies))) continue;
        changed++;
        if (job.discoveryBatchId) batchIds.add(job.discoveryBatchId);
    }
    await checkDiscoveryBatches(batchIds);
    return changed;
}

/** Mark stale download jobs through the manager's existing public seam. */
export async function markStaleJobsAsFailed(
    existingSnapshot: ReconciliationSnapshot | undefined,
    dependencies: StaleDownloadSweeperDependencies,
    now: Date = new Date(),
): Promise<number> {
    const activeJobs = await prisma.downloadJob.findMany({
        where: { status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES } },
    });
    const spotifyCount = activeJobs.filter(({ id }) =>
        id.startsWith("spotify_"),
    ).length;
    if (spotifyCount > 0) {
        sessionLog(
            "CLEANUP",
            `Checking ${activeJobs.length} active jobs (${spotifyCount} Spotify import)`,
        );
    }
    const classified = classifyStaleDownloadJobs(
        activeJobs,
        existingSnapshot,
        now,
        (snapshot, downloadId) =>
            lidarrService.isDownloadActiveInSnapshot(snapshot, downloadId),
    );
    const timedOut = await failAbandonedRetries(
        classified.abandonedRetries,
        now,
    );
    const failed = await failStalePendingJobs(classified.stalePendingJobs);
    await checkDiscoveryBatches(
        new Set(
            failed.flatMap((job) =>
                job.discoveryBatchId ? [job.discoveryBatchId] : [],
            ),
        ),
    );
    await extendActiveJobs(classified.jobsToExtend);
    // reconcileWithLidarr completes the jobs whose album Lidarr just imported.
    const missing = classified.staleProcessingJobs.filter(
        (job) => !existingSnapshot || !isJobAvailable(job, existingSnapshot),
    );
    const processed = await finishStaleJobs(missing, dependencies);
    return failed.length + processed + timedOut;
}
