import type { DownloadJob } from "@prisma/client";
import { prisma } from "../../utils/db";
import { toErrorMessage } from "../../utils/errors";
import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";
import { yieldToEventLoop } from "../../utils/async";
import { parseArtistAlbumSubject } from "../../utils/downloadSubject";
import {
    completeActiveDownloads,
    updateTrackedJob,
} from "../downloadJobStatus";
import { hasProviderProcessor } from "./providerOwnership";
import { lidarrService, type ReconciliationSnapshot } from "../lidarr";
import { lidarrErrorLogFields } from "../lidarr/lidarrHttpClient";

type ReconcileResult = {
    reconciled: number;
    errors: string[];
    snapshot?: ReconciliationSnapshot;
};

type QueueSyncResult = { cancelled: number; errors: string[] };

async function checkDiscoveryBatches(batchIds: Set<string>): Promise<void> {
    if (batchIds.size === 0) return;
    const { discoverWeeklyService } = await import("../discoverWeekly");
    for (const batchId of batchIds) {
        await discoverWeeklyService.checkBatchCompletion(batchId);
        await yieldToEventLoop();
    }
}

/**
 * Scan for files that Lidarr imported without a webhook. A discovery batch
 * queues its own scan. Request the scan before the jobs are completed: when it
 * fails, they stay active and the next cycle tries again.
 */
async function requestScanForImports(
    jobs: Pick<DownloadJob, "discoveryBatchId">[],
): Promise<void> {
    if (jobs.every((job) => job.discoveryBatchId)) return;
    const { requestCoalescedLibraryScan } =
        await import("../coalescedLibraryScan");
    await requestCoalescedLibraryScan(null, "lidarr-reconciliation");
}

/** Whether Lidarr already has files for the album of a job. */
export function isJobAvailable(
    job: DownloadJob,
    snapshot: ReconciliationSnapshot,
): boolean {
    const metadata = asPlainObject(job.metadata);
    const albumMbid =
        job.targetMbid ||
        String(metadata.albumMbid || metadata.lidarrMbid || "");
    const artistName =
        typeof metadata.artistName === "string"
            ? metadata.artistName
            : undefined;
    const albumTitle =
        typeof metadata.albumTitle === "string"
            ? metadata.albumTitle
            : undefined;
    if (
        lidarrService.isAlbumAvailableInSnapshot(
            snapshot,
            albumMbid,
            artistName,
            albumTitle,
        )
    ) {
        return true;
    }
    if (
        typeof metadata.lidarrMbid === "string" &&
        metadata.lidarrMbid !== albumMbid &&
        lidarrService.isAlbumAvailableInSnapshot(
            snapshot,
            metadata.lidarrMbid,
            undefined,
            undefined,
        )
    ) {
        return true;
    }
    if (artistName || !job.subject) return false;
    const parsed = parseArtistAlbumSubject(job.subject);
    return (
        parsed.artist !== job.subject &&
        lidarrService.isAlbumAvailableInSnapshot(
            snapshot,
            undefined,
            parsed.artist,
            parsed.album,
        )
    );
}

/** Reconcile processing jobs against a caller-owned Lidarr snapshot. */
export async function reconcileWithLidarr(
    existingSnapshot?: ReconciliationSnapshot,
): Promise<ReconcileResult> {
    const processingJobs = await prisma.downloadJob.findMany({
        where: { status: "processing" },
    });
    if (processingJobs.length === 0) return { reconciled: 0, errors: [] };
    if (!existingSnapshot) return { reconciled: 0, errors: [] };
    const available = processingJobs.filter(
        (job) =>
            !hasProviderProcessor(job.metadata) &&
            isJobAvailable(job, existingSnapshot),
    );
    await requestScanForImports(available);
    const completed = await completeActiveDownloads(
        available.map((job) => job.id),
        new Date(),
        "processing",
    );
    await checkDiscoveryBatches(
        new Set(
            completed.flatMap((job) =>
                job.discoveryBatchId ? [job.discoveryBatchId] : [],
            ),
        ),
    );
    return {
        reconciled: completed.length,
        errors: [],
        snapshot: existingSnapshot,
    };
}

interface QueueSyncPlan {
    reset: DownloadJob[];
    increment: Array<[DownloadJob, number]>;
    replace: Array<{
        job: DownloadJob;
        newDownloadId: string;
        oldDownloadId: string;
    }>;
    complete: DownloadJob[];
    fail: Array<[DownloadJob, number]>;
}

function emptyQueueSyncPlan(): QueueSyncPlan {
    return {
        reset: [],
        increment: [],
        replace: [],
        complete: [],
        fail: [],
    };
}

function findReplacement(
    snapshot: ReconciliationSnapshot,
    artistName: string | undefined,
    albumTitle: string | undefined,
): string | undefined {
    if (!albumTitle) return undefined;
    const searchAlbum = albumTitle.toLowerCase();
    const searchArtist = artistName?.toLowerCase();
    const item = Array.from(snapshot.queue.values()).find((candidate) => {
        const title = candidate.title?.toLowerCase() || "";
        return (
            Boolean(candidate.downloadId) &&
            title.includes(searchAlbum) &&
            (!searchArtist || title.includes(searchArtist))
        );
    });
    return item?.downloadId;
}

function planMissingJob(
    job: DownloadJob,
    snapshot: ReconciliationSnapshot,
    plan: QueueSyncPlan,
): void {
    const metadata = asPlainObject(job.metadata);
    const missingCount =
        (typeof metadata.queueSyncMissingCount === "number"
            ? metadata.queueSyncMissingCount
            : 0) + 1;
    if (missingCount < 3) {
        plan.increment.push([job, missingCount]);
        return;
    }
    const artistName =
        typeof metadata.artistName === "string"
            ? metadata.artistName
            : undefined;
    const albumTitle =
        typeof metadata.albumTitle === "string"
            ? metadata.albumTitle
            : undefined;
    const replacement = findReplacement(snapshot, artistName, albumTitle);
    if (replacement && job.lidarrRef) {
        plan.replace.push({
            job,
            newDownloadId: replacement,
            oldDownloadId: job.lidarrRef,
        });
        return;
    }
    if (
        lidarrService.isAlbumAvailableInSnapshot(
            snapshot,
            job.targetMbid || undefined,
            artistName,
            albumTitle,
        )
    ) {
        plan.complete.push(job);
        return;
    }
    plan.fail.push([job, missingCount]);
}

function buildQueueSyncPlan(
    processingJobs: DownloadJob[],
    snapshot: ReconciliationSnapshot,
): QueueSyncPlan {
    const plan = emptyQueueSyncPlan();
    for (const job of processingJobs) {
        if (!job.lidarrRef || hasProviderProcessor(job.metadata)) continue;
        const metadata = asPlainObject(job.metadata);
        if (snapshot.queue.has(job.lidarrRef)) {
            if (
                typeof metadata.queueSyncMissingCount === "number" &&
                metadata.queueSyncMissingCount > 0
            ) {
                plan.reset.push(job);
            }
            continue;
        }
        planMissingJob(job, snapshot, plan);
    }
    return plan;
}

async function applyCounterUpdates(plan: QueueSyncPlan): Promise<void> {
    for (const job of plan.reset) {
        await updateTrackedJob(job, {
            queueSyncMissingCount: 0,
            lastQueueSyncFound: new Date().toISOString(),
        });
    }
    for (const [job, missingCount] of plan.increment) {
        await updateTrackedJob(job, {
            queueSyncMissingCount: missingCount,
            lastQueueSyncCheck: new Date().toISOString(),
        });
    }
}

async function applyReplacementUpdates(plan: QueueSyncPlan): Promise<void> {
    for (const { job, newDownloadId, oldDownloadId } of plan.replace) {
        await updateTrackedJob(
            job,
            {
                previousDownloadId: oldDownloadId,
                replacementDetected: true,
                replacementDetectedAt: new Date().toISOString(),
                queueSyncMissingCount: 0,
            },
            { lidarrRef: newDownloadId, error: null },
        );
    }
}

async function completeTrackedJob(job: DownloadJob): Promise<boolean> {
    const completedAt = new Date();
    return updateTrackedJob(
        job,
        {
            completedAt: completedAt.toISOString(),
            queueSyncCompleted: true,
            queueSyncMissingCount: 0,
        },
        { status: "completed", completedAt, error: null },
    );
}

async function failMissingJob(
    job: DownloadJob,
    missingCount: number,
): Promise<boolean> {
    const completedAt = new Date();
    return updateTrackedJob(
        job,
        {
            cancelledAt: completedAt.toISOString(),
            queueSyncCancelled: true,
            queueSyncMissingCount: missingCount,
        },
        {
            status: "failed",
            error: "Lidarr queue sync: Download not found after 90s (3 checks).",
            completedAt,
            lidarrRef: null,
        },
    );
}

async function applyTerminalUpdates(plan: QueueSyncPlan): Promise<number> {
    const batches = new Set<string>();
    let count = 0;
    await requestScanForImports(plan.complete);
    for (const job of plan.complete) {
        if (!(await completeTrackedJob(job))) continue;
        if (job.discoveryBatchId) batches.add(job.discoveryBatchId);
        count++;
    }
    for (const [job, missingCount] of plan.fail) {
        if (!(await failMissingJob(job, missingCount))) continue;
        if (job.discoveryBatchId) batches.add(job.discoveryBatchId);
        count++;
    }
    await checkDiscoveryBatches(batches);
    return count;
}

/** Sync tracked download identifiers against a caller-owned Lidarr snapshot. */
export async function syncWithLidarrQueue(
    existingSnapshot?: ReconciliationSnapshot,
): Promise<QueueSyncResult> {
    const processingJobs = await prisma.downloadJob.findMany({
        where: { status: "processing", lidarrRef: { not: null } },
    });
    if (processingJobs.length === 0 || !existingSnapshot) {
        return { cancelled: 0, errors: [] };
    }
    try {
        const plan = buildQueueSyncPlan(processingJobs, existingSnapshot);
        await applyCounterUpdates(plan);
        await applyReplacementUpdates(plan);
        const cancelled = await applyTerminalUpdates(plan);
        return { cancelled, errors: [] };
    } catch (error) {
        logger.error(
            "[QUEUE-SYNC] Failed to sync with Lidarr queue:",
            lidarrErrorLogFields(error),
        );
        return { cancelled: 0, errors: [toErrorMessage(error)] };
    }
}
