import type { DownloadJob } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { songDownloadQueue } from "../../workers/queues";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    updateActiveDownload,
} from "../downloadJobStatus";
import {
    persistQueueAdmissionFailure,
    retainedQueueJobHandlesRow,
} from "../download/durableQueueJob";
import {
    isSongDownloadQueueOwned,
    SONG_DOWNLOAD_JOB_NAME,
    SONG_DOWNLOAD_QUEUE_OWNER,
    songDownloadQueueJobId,
} from "./songDownloadOwnership";

const log = logger.child("SongDownloadQueueService");
const queueContext = { label: "song download", log };
const RECOVERY_AGE_MS = 5 * 60_000;
const RECOVERY_LIMIT = 20;

/** Bull payload for one song download. The persisted row holds everything else. */
export interface SongDownloadPayload {
    jobId: string;
}

/** Add one persisted song download to the durable queue. */
export async function enqueueSongDownload(jobId: string): Promise<void> {
    const payload: SongDownloadPayload = { jobId };
    try {
        await songDownloadQueue.add(SONG_DOWNLOAD_JOB_NAME, payload, {
            jobId: songDownloadQueueJobId(jobId),
        });
        log.debug("Song download queued", { jobId });
    } catch (error) {
        await persistQueueAdmissionFailure(
            jobId,
            { owns: isSongDownloadQueueOwned },
            queueContext,
        );
        throw error;
    }
}

/** Supervise a fire-and-forget enqueue. Recovery retries a failed admission. */
export function enqueueSongDownloadInBackground(jobId: string): void {
    void enqueueSongDownload(jobId).catch(() => {
        log.error("Song download enqueue failed", { jobId });
    });
}

type SongRow = Pick<DownloadJob, "id" | "type" | "userId" | "targetMbid">;

async function findStaleSongJobs(now: Date): Promise<SongRow[]> {
    return prisma.downloadJob.findMany({
        where: {
            type: "track",
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            updatedAt: { lt: new Date(now.getTime() - RECOVERY_AGE_MS) },
            metadata: {
                path: ["queuedVia"],
                equals: SONG_DOWNLOAD_QUEUE_OWNER,
            },
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: RECOVERY_LIMIT,
        select: { id: true, type: true, userId: true, targetMbid: true },
    });
}

function persistExhaustedFailure(job: SongRow): Promise<boolean> {
    return updateActiveDownload(job, {
        status: "failed",
        error: "Download failed",
        completedAt: new Date(),
    });
}

/**
 * Settle a bounded batch of song jobs that Bull lost: finalize an exhausted
 * failure and enqueue a missing job again. Returns the number enqueued.
 */
export async function recoverSongDownloads(now = new Date()): Promise<number> {
    let enqueued = 0;
    for (const job of await findStaleSongJobs(now)) {
        const handled = await retainedQueueJobHandlesRow(
            {
                jobId: job.id,
                queueJobId: songDownloadQueueJobId(job.id),
                queue: songDownloadQueue,
                persistFailure: () => persistExhaustedFailure(job),
            },
            queueContext,
        );
        if (handled) continue;
        await enqueueSongDownload(job.id);
        enqueued += 1;
    }
    return enqueued;
}
