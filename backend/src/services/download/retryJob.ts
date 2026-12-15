import type { DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { isPlainObject } from "../../utils/plainObject";
import { sessionLog } from "../../utils/playlistLogger";
import { withPrismaRetry } from "../../utils/prismaRetry";
import { requestCoalescedLibraryScan } from "../coalescedLibraryScan";
import { inlineRetryWhere } from "./providerOwnership";
import type { SOULSEEK_INCOMPLETE_SEARCH } from "../soulseek/albumFolderDownload";

const log = logger.child("DownloadRetry");

/** Restrict history lookups and replacements to a failed job owned by this user. */
export function retryableJob(id: string, userId: string) {
    return { id, userId, status: { in: ["failed", "exhausted"] } };
}

/** Create a retry and dismiss the previous row together. Never hide a rejected retry. */
export async function createRetryJob(
    data: Prisma.DownloadJobUncheckedCreateInput,
    priorId?: string,
) {
    if (!priorId) return prisma.downloadJob.create({ data });
    return prisma.$transaction(async (tx) => {
        const job = await tx.downloadJob.create({ data });
        await tx.downloadJob.update({
            where: retryableJob(priorId, data.userId),
            data: { cleared: true },
        });
        return job;
    });
}

/** Persist one outcome only while the retry still owns inline Soulseek work. */
export async function updateSoulseekRetry(
    jobId: string,
    data: Prisma.DownloadJobUpdateManyMutationInput,
): Promise<boolean> {
    let attempts = 0;
    const where = { ...inlineRetryWhere(), id: jobId };
    return withPrismaRetry(
        "retryOutcome",
        async () => {
            attempts++;
            const result = await prisma.downloadJob.updateMany({ where, data });
            if (result.count === 1) return true;
            // A transient disconnect can hide a successful commit. Only this
            // completion's timestamp authorizes its follow-up scan.
            if (
                attempts === 1 ||
                data.status !== "completed" ||
                !(data.completedAt instanceof Date)
            )
                return false;
            const completed = await prisma.downloadJob.findFirst({
                where: {
                    ...where,
                    status: "completed",
                    completedAt: data.completedAt,
                },
                select: { id: true },
            });
            return completed?.id === jobId;
        },
        { attempts: 2 },
    );
}

type RetryFailure =
    | typeof SOULSEEK_INCOMPLETE_SEARCH
    | "Download exception"
    | "Soulseek error"
    | "Download failed"
    | "Music path not configured"
    | "Soulseek credentials not configured"
    | "No matching files found"
    | "No tracks found on Soulseek, no MBID for Lidarr fallback";

/** Only code-owned messages may reach Activity or the playlist session log. */
export async function failSoulseekRetry(
    jobId: string,
    message: RetryFailure,
): Promise<void> {
    const failed = await updateSoulseekRetry(jobId, {
        status: "failed",
        completedAt: new Date(),
        error: message,
    });
    if (!failed) return;
    if (message === "Download failed" || message === "Download exception") {
        sessionLog(
            "PENDING-RETRY",
            message,
            message === "Download failed" ? "WARN" : "ERROR",
        );
    }
}

/** Keep the successful transfer if the follow-up library scan cannot start. */
export async function completeSoulseekRetry(
    job: DownloadJob,
    userId: string,
    trigger: "retry-pending-track" | "retry-spotify-import",
    patch: Prisma.InputJsonObject,
): Promise<void> {
    const completed = await updateSoulseekRetry(job.id, {
        status: "completed",
        completedAt: new Date(),
        error: null,
        metadata: {
            ...(isPlainObject(job.metadata) ? job.metadata : {}),
            ...patch,
        },
    });
    if (!completed) return;
    try {
        await requestCoalescedLibraryScan(userId, trigger);
    } catch {
        log.error("Failed to queue retry scan", { jobId: job.id });
        if (trigger === "retry-pending-track")
            sessionLog("PENDING-RETRY", "Failed to queue scan", "ERROR");
    }
}

/** Observe background provider and persistence failures separately. */
export function superviseRetry<T>(
    jobId: string,
    operation: () => Promise<T>,
    persist: (result: T) => Promise<void>,
    message: "Download exception" | "Soulseek error",
): void {
    void Promise.resolve()
        .then(operation)
        .then(persist, () => failSoulseekRetry(jobId, message))
        .catch(() => log.error("Failed to persist retry outcome", { jobId }));
}
