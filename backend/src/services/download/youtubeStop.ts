/** Reserve and reconcile one explicit YouTube Music album stop outside provider transactions. */
import { randomUUID } from "node:crypto";
import type { DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    TERMINAL_DOWNLOAD_JOB_STATUSES,
} from "../downloadJobStatus";
import type { YtAlbumDownloadJobStatus } from "../youtubeDownload";
import {
    ALBUM_STOP_TIMEOUT_MS,
    type AlbumStopTarget,
    matchesAlbumStop,
    savedAlbumStop,
} from "./youtubeStopPolicy";

const log = logger.child?.("YoutubeAlbumStop") ?? logger;
type Database = Pick<Prisma.TransactionClient, "downloadJob" | "musicRequest">;
type StopPhase = "sending" | "pending" | "retry" | "finished";
type ProviderOutcome = "cancelled" | "pending" | "retry" | "finished";
type Outcome = ProviderOutcome | "unavailable" | "shared" | "missing";

/** A short-lived claim stored before any provider call. It carries no authentication secrets. */
export type AlbumStopClaim = {
    id: string;
    userId: string;
    targetMbid: string;
    startedAt: Date | null;
    retry: boolean;
    state: AlbumStopTarget & {
        attempt: string;
        requestedAt: number;
        phase: StopPhase;
    };
};

function transferFilter(id: string) {
    return { metadata: { path: ["youtubeAlbumJobId"], equals: id } };
}

/** Protect other active owners of the same receipt, including dismissed or legacy jobs. */
export async function anotherAlbumOwner(
    db: Database,
    id: string,
    jobId: string,
) {
    const other = await db.downloadJob.findFirst({
        where: {
            id: { not: id },
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            ...transferFilter(jobId),
        },
        select: { id: true },
    });
    return Boolean(other);
}

/** Batch duplicate detection for a bounded Activity page without exposing other users. */
export async function sharedAlbumTransfers(ids: string[]) {
    const targets = [...new Set(ids)];
    const shared = new Set<string>();
    if (!targets.length) return shared;
    const limit = 2 * targets.length;
    const matches = await prisma.downloadJob.findMany({
        where: {
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            OR: targets.map(transferFilter),
        },
        select: { metadata: true },
        take: limit + 1,
    });
    if (matches.length > limit) return new Set(targets);
    const seen = new Set<string>();
    for (const row of matches) {
        const id = asPlainObject(row.metadata).youtubeAlbumJobId;
        if (typeof id !== "string") continue;
        if (seen.has(id)) shared.add(id);
        seen.add(id);
    }
    return shared;
}

function stopWhere(job: DownloadJob) {
    return {
        id: job.id,
        userId: job.userId,
        type: "album",
        targetMbid: job.targetMbid,
        status: "processing",
        startedAt: job.startedAt,
        updatedAt: job.updatedAt,
        lidarrRef: null,
        lidarrAlbumId: null,
        correlationId: null,
        discoveryBatchId: null,
        metadata: { equals: job.metadata as Prisma.InputJsonObject },
    };
}

function stopData(job: DownloadJob, claim: AlbumStopClaim, phase: StopPhase) {
    return {
        metadata: {
            ...asPlainObject(job.metadata),
            youtubeAlbumStop: { ...claim.state, phase },
        } as Prisma.InputJsonObject,
    };
}

/** Lock the current job through a conditional write before checking its dependents. */
export async function reserveAlbumStop(
    tx: Prisma.TransactionClient,
    job: DownloadJob,
    target: AlbumStopTarget,
): Promise<AlbumStopClaim | null> {
    const claim: AlbumStopClaim = {
        id: job.id,
        userId: job.userId,
        targetMbid: job.targetMbid,
        startedAt: job.startedAt,
        retry: Boolean(savedAlbumStop(job, target)),
        state: {
            ...target,
            attempt: randomUUID(),
            requestedAt: Date.now(),
            phase: "sending",
        },
    };
    const changed = await tx.downloadJob.updateMany({
        where: stopWhere(job),
        data: stopData(job, claim, "sending"),
    });
    return changed.count === 1 ? claim : null;
}

async function readStopClaim(
    claim: AlbumStopClaim,
): Promise<DownloadJob | Outcome> {
    const job = await prisma.downloadJob.findFirst({
        where: { id: claim.id, userId: claim.userId },
    });
    if (!job) return "missing";
    if (job.status === "cancelled") return "cancelled";
    if (TERMINAL_DOWNLOAD_JOB_STATUSES.some((status) => job.status === status))
        return "finished";
    if (!matchesAlbumStop(job, claim.state, claim)) return "unavailable";
    const saved = savedAlbumStop(job, claim.state);
    if (saved?.attempt !== claim.state.attempt || saved.phase !== "sending")
        return "unavailable";
    return job;
}

async function recheckStop(claim: AlbumStopClaim): Promise<Outcome | null> {
    const job = await readStopClaim(claim);
    if (typeof job === "string") return job;
    if (await anotherAlbumOwner(prisma, job.id, claim.state.jobId))
        return "shared";
    const approved = await prisma.musicRequest.findFirst({
        where: { downloadJobId: job.id, status: "approved" },
        select: { id: true },
    });
    return approved ? "shared" : null;
}

function stopResult(
    job: DownloadJob,
    claim: AlbumStopClaim,
    outcome: ProviderOutcome | "shared",
) {
    if (outcome === "shared") {
        // No DELETE was sent. A previous attempt may still have reached the sidecar.
        if (claim.retry) return stopData(job, claim, "retry");
        const metadata = { ...asPlainObject(job.metadata) };
        delete metadata.youtubeAlbumStop;
        return { metadata: metadata as Prisma.InputJsonObject };
    }
    const data = stopData(
        job,
        claim,
        outcome === "cancelled" ? "pending" : outcome,
    );
    if (outcome !== "cancelled") return data;
    return {
        ...data,
        status: "cancelled",
        cleared: true,
        completedAt: new Date(),
        error: null,
    };
}

async function recordStop(
    claim: AlbumStopClaim,
    outcome: ProviderOutcome | "shared",
): Promise<Outcome> {
    for (let pass = 0; pass < 3; pass++) {
        const job = await readStopClaim(claim);
        if (typeof job === "string") return job;
        const saved = await prisma.downloadJob.updateMany({
            where: stopWhere(job),
            data: stopResult(job, claim, outcome),
        });
        if (saved.count === 1) return outcome;
    }
    // The worker also watches this receipt. An interrupted claim becomes retryable.
    return outcome === "cancelled" ? "pending" : outcome;
}

function providerOutcome(result: YtAlbumDownloadJobStatus): ProviderOutcome {
    if (result.status === "cancelled") return "cancelled";
    if (result.status === "failed" || result.status === "completed")
        return "finished";
    return "pending";
}

async function contactAlbumProvider(
    claim: AlbumStopClaim,
    method: "read" | "stop",
    signal: AbortSignal,
): Promise<ProviderOutcome> {
    const { jobId, browseId } = claim.state;
    const { youtubeDownloadService } = await import("../youtubeDownload");
    try {
        const result =
            method === "read"
                ? await youtubeDownloadService.getAlbumDownloadJobStatus(
                      jobId,
                      browseId,
                      signal,
                  )
                : await youtubeDownloadService.cancelAlbumDownload(
                      jobId,
                      browseId,
                      signal,
                  );
        return providerOutcome(result);
    } catch {
        log.warn("Album stop not confirmed", { jobId: claim.id, method });
        return "retry";
    }
}

/** Check both sidecar IDs and current ownership before issuing one idempotent stop. */
export async function stopYoutubeAlbum(
    claim: AlbumStopClaim,
): Promise<Outcome> {
    const signal = AbortSignal.timeout(ALBUM_STOP_TIMEOUT_MS);
    const current = await contactAlbumProvider(claim, "read", signal);
    if (current !== "pending") return recordStop(claim, current);
    const conflict = await recheckStop(claim);
    if (conflict === "shared") return recordStop(claim, conflict);
    if (conflict) return conflict;
    if (signal.aborted) return recordStop(claim, "retry");
    const result = await contactAlbumProvider(claim, "stop", signal);
    return recordStop(claim, result);
}
