import { type DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { asPlainObject } from "../../utils/plainObject";
import {
    ARTIST_DOWNLOAD_EXPANSION_OWNER,
    isAlbumDownloadQueueOwned,
} from "../albumDownloadQueueOwnership";
import { TERMINAL_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";
import { hasLidarrReference } from "./providerOwnership";
import {
    albumStopAction,
    albumStopTarget,
    matchesAlbumStop,
    hasAlbumStop,
} from "./youtubeStopPolicy";
import {
    type AlbumStopClaim,
    anotherAlbumOwner,
    reserveAlbumStop,
    sharedAlbumTransfers,
    stopYoutubeAlbum,
} from "./youtubeStop";

type Actor = { id: string; role: string };
type ActivityAction =
    | "cancel"
    | "shared"
    | "lidarr"
    | "unavailable"
    | "retry"
    | "pending"
    | "finished";
type CancellationResult =
    Exclude<ActivityAction, "cancel"> | "missing" | "cancelled";
class ApprovedDownload extends Error {}

function canStartLocally(job: DownloadJob): boolean {
    if (
        job.status !== "pending" ||
        job.startedAt !== null ||
        job.discoveryBatchId !== null
    )
        return false;
    const metadata = asPlainObject(job.metadata);
    if (
        metadata.currentSource !== undefined ||
        metadata.spotifyImportJobId !== undefined ||
        metadata.downloadType === "spotify_import" ||
        metadata.youtubeAlbumJobId !== undefined ||
        metadata.youtubeAlbumBrowseId !== undefined ||
        hasAlbumStop(metadata) ||
        metadata.tidalAlbumJobId !== undefined
    )
        return false;
    if (job.type === "album") return isAlbumDownloadQueueOwned(job.metadata);
    return (
        job.type === "artist" &&
        metadata.queuedVia === ARTIST_DOWNLOAD_EXPANSION_OWNER
    );
}

function actionFor(job: DownloadJob, now: number): ActivityAction {
    if (hasLidarrReference(job)) return "lidarr";
    if (job.status === "processing") return albumStopAction(job, now);
    return canStartLocally(job) ? "cancel" : "unavailable";
}

function stopCandidate(job: DownloadJob, now: number) {
    if (job.status !== "pending" && job.status !== "processing") return null;
    const action = actionFor(job, now);
    const eligible = action === "cancel" || action === "retry";
    const transfer = eligible ? albumStopTarget(job)?.jobId : undefined;
    return { job, eligible, transfer, action };
}

async function protectedJobs(ids: string[]) {
    const approvals = ids.length
        ? await prisma.musicRequest.groupBy({
              by: ["downloadJobId"],
              where: { downloadJobId: { in: ids }, status: "approved" },
          })
        : [];
    return new Set(approvals.map((row) => row.downloadJobId));
}

/** Attach display hints to active rows. Every write rechecks ownership and approvals. */
export async function withDownloadActions(jobs: DownloadJob[]) {
    const now = Date.now();
    const candidates = jobs.map((job) => stopCandidate(job, now));
    const ids = candidates.flatMap((item) =>
        item?.eligible ? [item.job.id] : [],
    );
    const transfers = candidates.flatMap((item) =>
        item?.transfer ? [item.transfer] : [],
    );
    const [approved, duplicates] = await Promise.all([
        protectedJobs(ids),
        sharedAlbumTransfers(transfers),
    ]);
    return jobs.map((job, i) => {
        const item = candidates[i];
        if (!item) return job;
        const shared =
            approved.has(job.id) ||
            (item.transfer && duplicates.has(item.transfer));
        return { ...job, cancelAction: shared ? "shared" : item.action };
    });
}

function immutableResult(job: DownloadJob): CancellationResult | "cancel" {
    if (job.status === "cancelled") return "cancelled";
    if (TERMINAL_DOWNLOAD_JOB_STATUSES.some((status) => status === job.status))
        return "finished";
    return actionFor(job, Date.now());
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
        type: job.type,
        targetMbid: job.targetMbid,
        metadata: { equals: job.metadata ?? Prisma.AnyNull },
        updatedAt: job.updatedAt,
        status: "pending",
        startedAt: null,
        lidarrRef: null,
        lidarrAlbumId: null,
        correlationId: null,
        discoveryBatchId: null,
    };
}

async function cancelPending(tx: Prisma.TransactionClient, job: DownloadJob) {
    const changed = await tx.downloadJob.updateMany({
        where: pendingSnapshot(job),
        data: {
            status: "cancelled",
            cleared: true,
            completedAt: new Date(),
            error: null,
        },
    });
    if (changed.count === 0) return null;
    await protectApprovedRequest(tx, job.id);
    return "cancelled" as const;
}

async function claimTransfer(
    tx: Prisma.TransactionClient,
    original: DownloadJob,
): Promise<CancellationResult | AlbumStopClaim> {
    const target = albumStopTarget(original);
    if (!target) return "unavailable";
    let job = original;
    // Progress can change metadata during reservation. Never follow a replacement.
    for (let pass = 0; pass < 3; pass++) {
        const claim = await reserveAlbumStop(tx, job, target);
        if (claim) {
            await protectApprovedRequest(tx, job.id);
            if (await anotherAlbumOwner(tx, job.id, target.jobId))
                throw new ApprovedDownload();
            return claim;
        }
        const latest = await tx.downloadJob.findFirst({
            where: { id: original.id, userId: original.userId },
        });
        if (!latest) return "missing";
        const action = immutableResult(latest);
        if (action !== "cancel" && action !== "retry") return action;
        if (!matchesAlbumStop(latest, target, original)) return "unavailable";
        job = latest;
    }
    return "retry";
}

async function claimCancellation(
    tx: Prisma.TransactionClient,
    id: string,
    actor: Actor,
): Promise<CancellationResult | AlbumStopClaim> {
    const where = actor.role === "admin" ? { id } : { id, userId: actor.id };
    const job = await tx.downloadJob.findFirst({ where });
    if (!job) return "missing";
    const decision = immutableResult(job);
    if (decision !== "cancel" && decision !== "retry") return decision;
    if (job.status !== "pending") return claimTransfer(tx, job);
    const result = await cancelPending(tx, job);
    if (result) return result;
    const latest = await tx.downloadJob.findFirst({ where });
    if (!latest) return "missing";
    const current = immutableResult(latest);
    return current === "cancel" ? "unavailable" : current;
}

/** Stop an owned or operator-managed job. Contact the provider only after commit. */
export async function cancelDownload(
    id: string,
    actor: Actor,
): Promise<CancellationResult> {
    if (!id || !actor.id) return "missing";
    try {
        const result = await prisma.$transaction((tx) =>
            claimCancellation(tx, id, actor),
        );
        return typeof result === "string"
            ? result
            : await stopYoutubeAlbum(result);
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
