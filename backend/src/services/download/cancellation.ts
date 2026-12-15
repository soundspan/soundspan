import type { DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { asPlainObject } from "../../utils/plainObject";
import {
    ARTIST_DOWNLOAD_EXPANSION_OWNER,
    isAlbumDownloadQueueOwned,
} from "../albumDownloadQueueOwnership";
import { TERMINAL_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";

type Actor = { id: string; role: string };
type ActivityAction = "cancel" | "shared" | "lidarr" | "unavailable";
type CancellationResult =
    Exclude<ActivityAction, "cancel"> | "missing" | "cancelled" | "finished";
class ApprovedDownload extends Error {}

function hasLidarrReference(job: DownloadJob): boolean {
    const metadata = asPlainObject(job.metadata);
    return Boolean(
        job.lidarrRef ||
        job.lidarrAlbumId ||
        job.correlationId ||
        metadata.downloadId ||
        metadata.lidarrAlbumId ||
        metadata.source === "lidarr-auto-grab" ||
        metadata.interactiveDownload ||
        metadata.currentSource === "lidarr",
    );
}

function canStartLocally(job: DownloadJob): boolean {
    if (
        job.status !== "pending" ||
        job.startedAt !== null ||
        job.discoveryBatchId !== null
    )
        return false;
    const metadata = asPlainObject(job.metadata);
    if (
        metadata.currentSource ||
        metadata.spotifyImportJobId ||
        metadata.downloadType === "spotify_import" ||
        metadata.youtubeAlbumJobId ||
        metadata.tidalAlbumJobId
    )
        return false;
    if (job.type === "album") return isAlbumDownloadQueueOwned(job.metadata);
    return (
        job.type === "artist" &&
        metadata.queuedVia === ARTIST_DOWNLOAD_EXPANSION_OWNER
    );
}

function actionFor(job: DownloadJob): ActivityAction {
    if (hasLidarrReference(job)) return "lidarr";
    return canStartLocally(job) ? "cancel" : "unavailable";
}

/** Attach display hints to active rows. Every write must recheck ownership and approvals. */
export async function withDownloadActions(jobs: DownloadJob[]) {
    const actions = jobs.map((job) =>
        job.status === "pending" || job.status === "processing"
            ? actionFor(job)
            : null,
    );
    const ids = jobs
        .filter((_, i) => actions[i] === "cancel")
        .map((job) => job.id);
    const approvals = ids.length
        ? await prisma.musicRequest.groupBy({
              by: ["downloadJobId"],
              where: { downloadJobId: { in: ids }, status: "approved" },
          })
        : [];
    const shared = new Set(approvals.map((row) => row.downloadJobId));
    return jobs.map((job, i) => {
        if (!actions[i]) return job;
        return {
            ...job,
            cancelAction: shared.has(job.id) ? "shared" : actions[i],
        };
    });
}

function immutableResult(job: DownloadJob): CancellationResult | "cancel" {
    if (job.status === "cancelled") return "cancelled";
    if (TERMINAL_DOWNLOAD_JOB_STATUSES.some((status) => status === job.status))
        return "finished";
    return actionFor(job);
}

// Approval locks an existing job before linking it. Inspect dependents after
// acquiring the row through the conditional write so a prior approval wins.
async function protectApprovedRequest(
    tx: Prisma.TransactionClient,
    id: string,
) {
    const approval = await tx.musicRequest.findFirst({
        where: { downloadJobId: id, status: "approved" },
        select: { id: true },
    });
    if (approval) throw new ApprovedDownload();
}

function pendingSnapshot(job: DownloadJob) {
    return {
        id: job.id,
        userId: job.userId,
        updatedAt: job.updatedAt,
        status: "pending",
        startedAt: null,
        lidarrRef: null,
        lidarrAlbumId: null,
        correlationId: null,
        discoveryBatchId: null,
    };
}

async function cancelPending(
    tx: Prisma.TransactionClient,
    id: string,
    actor: Actor,
): Promise<CancellationResult> {
    const where = actor.role === "admin" ? { id } : { id, userId: actor.id };
    const job = await tx.downloadJob.findFirst({ where });
    if (!job) return "missing";
    const decision = immutableResult(job);
    if (decision !== "cancel") return decision;
    const changed = await tx.downloadJob.updateMany({
        where: pendingSnapshot(job),
        data: {
            status: "cancelled",
            cleared: true,
            completedAt: new Date(),
            error: null,
        },
    });
    if (changed.count === 0) {
        const latest = await tx.downloadJob.findFirst({ where });
        if (!latest) return "missing";
        const result = immutableResult(latest);
        return result === "cancel" ? "unavailable" : result;
    }
    await protectApprovedRequest(tx, id);
    return "cancelled";
}

/** Stop an owned or operator-managed queued job without deleting its durable state. */
export async function cancelDownload(
    id: string,
    actor: Actor,
): Promise<CancellationResult> {
    if (!id || !actor.id) return "missing";
    try {
        return await prisma.$transaction((tx) => cancelPending(tx, id, actor));
    } catch (error) {
        if (error instanceof ApprovedDownload) return "shared";
        throw error;
    }
}

async function finishManualJob(
    tx: Prisma.TransactionClient,
    id: string,
    userId: string,
    status: "completed" | "failed",
) {
    const job = await tx.downloadJob.findFirst({ where: { id, userId } });
    if (!job) return "missing";
    if (
        job.status !== "pending" ||
        job.metadata !== null ||
        job.startedAt ||
        job.discoveryBatchId ||
        hasLidarrReference(job)
    )
        return "managed";
    const [updated] = await tx.downloadJob.updateManyAndReturn({
        where: pendingSnapshot(job),
        data: { status, completedAt: new Date() },
    });
    if (!updated) return "managed";
    await protectApprovedRequest(tx, id);
    return updated;
}

/** Keep the legacy manual completion route off worker and provider lifecycles. */
export async function finishManualDownload(
    id: string,
    userId: string,
    status: "completed" | "failed",
) {
    try {
        return await prisma.$transaction((tx) =>
            finishManualJob(tx, id, userId, status),
        );
    } catch (error) {
        if (error instanceof ApprovedDownload) return "managed";
        throw error;
    }
}
