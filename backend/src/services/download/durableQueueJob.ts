/** Admission and recovery rules shared by queues that own persisted download rows. */
import type { DownloadJob, Prisma } from "@prisma/client";
import type Bull from "bull";
import { prisma } from "../../utils/db";
import type { Logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";

/** Names the queue in log lines, for example "album download". */
interface QueueContext {
    label: string;
    log: Pick<Logger, "debug" | "error">;
}

/** Proves that the queue still owns a pending row before it is annotated. */
interface PendingRowOwnership {
    owns: (metadata: DownloadJob["metadata"]) => boolean;
    where?: Prisma.DownloadJobWhereInput;
}

/** Keep the row pending for recovery and tell its owner why it is waiting. */
export async function persistQueueAdmissionFailure(
    jobId: string,
    ownership: PendingRowOwnership,
    { label, log }: QueueContext,
): Promise<void> {
    try {
        const job = await prisma.downloadJob.findUnique({
            where: { id: jobId, status: "pending" },
            select: { metadata: true, updatedAt: true },
        });
        if (!job || !ownership.owns(job.metadata)) return;
        const result = await prisma.downloadJob.updateMany({
            where: {
                id: jobId,
                status: "pending",
                updatedAt: job.updatedAt,
                ...ownership.where,
            },
            data: {
                metadata: {
                    ...asPlainObject(job.metadata),
                    statusText: "Queue admission failed — retrying",
                },
            },
        });
        if (result.count === 0)
            log.debug("Queue admission raced a job transition", { jobId });
    } catch {
        log.error(`Failed to persist ${label} queue admission failure`, {
            jobId,
        });
    }
}

type RetainedQueueJob = Readonly<{ remove: () => Promise<void> }>;

async function finalizeRetainedFailure(
    jobId: string,
    queueJob: RetainedQueueJob,
    persistFailure: () => Promise<unknown>,
    { label, log }: QueueContext,
): Promise<void> {
    try {
        await persistFailure();
        await queueJob.remove();
    } catch {
        log.error(`Failed to finalize retained ${label} queue failure`, {
            jobId,
        });
    }
}

async function removeIncoherentQueueJob(
    jobId: string,
    queueJob: RetainedQueueJob,
    { label, log }: QueueContext,
): Promise<void> {
    try {
        await queueJob.remove();
    } catch {
        log.error(`Failed to remove incoherent ${label} queue job`, { jobId });
    }
}

/** One stale row checked against the Bull job that should own it. */
interface RetainedJobCheck {
    jobId: string;
    queueJobId: string;
    queue: Pick<Bull.Queue, "getJob">;
    /** Persist an exhausted Bull failure. Omit it to enqueue the row again. */
    persistFailure?: () => Promise<unknown>;
}

/**
 * Return true while Bull still owns the row, or once an exhausted failure has
 * been handled. False means that the caller must enqueue the row again.
 */
export async function retainedQueueJobHandlesRow(
    { jobId, queueJobId, queue, persistFailure }: RetainedJobCheck,
    context: QueueContext,
): Promise<boolean> {
    const queueJob = await queue.getJob(queueJobId);
    if (!queueJob) return false;
    const state = await queueJob.getState();
    switch (state) {
        case "waiting":
        case "active":
        case "delayed":
        case "paused":
            return true;
        case "failed":
            if (!persistFailure) break;
            await finalizeRetainedFailure(
                jobId,
                queueJob,
                persistFailure,
                context,
            );
            return true;
    }
    await removeIncoherentQueueJob(jobId, queueJob, context);
    return false;
}
