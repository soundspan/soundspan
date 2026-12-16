import { Prisma } from "@prisma/client";
import { hasYoutubeAlbumReceipt } from "./download/youtubeAlbumTransfer";
import {
    awaitingAlbumReceipt,
    submittedAlbumSource,
} from "./download/albumSubmission";
import type { AlbumDownloadDispatchParams } from "./downloadDispatcher";
import { albumDownloadQueue, artistExpansionQueue } from "../workers/queues";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import {
    ALBUM_DOWNLOAD_QUEUE_OWNER,
    ARTIST_DOWNLOAD_EXPANSION_OWNER,
    albumDownloadQueueJobId,
} from "./albumDownloadQueueOwnership";
import { asPlainObject } from "../utils/plainObject";
import {
    hasProviderProcessor,
    reconcilableSource,
} from "./download/providerOwnership";

const log = logger.child("AlbumDownloadQueueService");
const ALBUM_DOWNLOAD_JOB_NAME = "album-download";
export const ARTIST_DOWNLOAD_EXPANSION_JOB_NAME = "artist-download-expand";
const ALBUM_DOWNLOAD_RECOVERY_AGE_MS = 5 * 60_000;
const ALBUM_DOWNLOAD_RECOVERY_LIMIT = 20;

function artistDownloadQueueJobId(jobId: string): string {
    return `artistdl:${jobId}`;
}

function readMetadataString(
    metadata: unknown,
    key:
        | "artistName"
        | "artistMbid"
        | "albumTitle"
        | "downloadType"
        | "rootFolderPath",
): string | undefined {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return undefined;
    }
    const value = (metadata as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
}

async function persistQueueAdmissionFailure(jobId: string): Promise<void> {
    try {
        const job = await prisma.downloadJob.findUnique({
            where: { id: jobId, status: "pending" },
            select: { metadata: true, updatedAt: true },
        });
        if (!job || hasProviderProcessor(job.metadata)) return;
        const result = await prisma.downloadJob.updateMany({
            where: {
                id: jobId,
                status: "pending",
                updatedAt: job.updatedAt,
                ...reconcilableSource(),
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
        log.error("Failed to persist album download queue admission failure", {
            jobId,
        });
    }
}

/** Payload for one durable artist discography-expansion job. */
export interface ArtistDownloadExpansionParams {
    jobId: string;
    artistMbid: string;
    artistName: string;
    downloadType: "library" | "discovery";
    rootFolderPath: string;
    userId: string;
}

/** Add one album download to the durable queue. */
export async function enqueueAlbumDownload(
    params: AlbumDownloadDispatchParams,
): Promise<void> {
    const queueJobId = albumDownloadQueueJobId(params.jobId);
    try {
        await albumDownloadQueue.add(ALBUM_DOWNLOAD_JOB_NAME, params, {
            jobId: queueJobId,
        });
        log.debug("Album download queued", {
            jobId: params.jobId,
            queueJobId,
        });
    } catch (error) {
        await persistQueueAdmissionFailure(params.jobId);
        throw error;
    }
}

/** Add one artist discography expansion to its durable worker queue. */
export async function enqueueArtistDownloadExpansion(
    params: ArtistDownloadExpansionParams,
): Promise<void> {
    const queueJobId = artistDownloadQueueJobId(params.jobId);
    try {
        await artistExpansionQueue.add(
            ARTIST_DOWNLOAD_EXPANSION_JOB_NAME,
            params,
            { jobId: queueJobId },
        );
        log.debug("Artist download expansion queued", {
            jobId: params.jobId,
            queueJobId,
        });
    } catch (error) {
        await persistQueueAdmissionFailure(params.jobId);
        throw error;
    }
}

async function findRecoveryCandidates(now: Date) {
    return prisma.downloadJob.findMany({
        where: {
            type: "album",
            status: "pending",
            cleared: false,
            createdAt: {
                lt: new Date(now.getTime() - ALBUM_DOWNLOAD_RECOVERY_AGE_MS),
            },
            metadata: {
                path: ["queuedVia"],
                equals: ALBUM_DOWNLOAD_QUEUE_OWNER,
            },
        },
        orderBy: { createdAt: "asc" },
        take: ALBUM_DOWNLOAD_RECOVERY_LIMIT,
        select: {
            id: true,
            targetMbid: true,
            subject: true,
            metadata: true,
        },
    });
}

function submittedProvider(
    source: "youtube" | "tidal",
    key: string,
): Prisma.DownloadJobWhereInput {
    return {
        metadata: { path: ["currentSource"], equals: source },
        AND: [{ metadata: { path: [key], not: Prisma.AnyNull } }],
    };
}

async function findSubmittedCandidates(now: Date) {
    return prisma.downloadJob.findMany({
        where: {
            type: "album",
            status: "processing",
            // Dismissing Activity leaves the worker responsible for the transfer.
            updatedAt: {
                lt: new Date(now.getTime() - ALBUM_DOWNLOAD_RECOVERY_AGE_MS),
            },
            metadata: {
                path: ["queuedVia"],
                equals: ALBUM_DOWNLOAD_QUEUE_OWNER,
            },
            OR: [
                submittedProvider("youtube", "youtubeAlbumBrowseId"),
                submittedProvider("youtube", "youtubeAlbumJobId"),
                submittedProvider("tidal", "tidalAlbumId"),
            ],
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: ALBUM_DOWNLOAD_RECOVERY_LIMIT,
        select: {
            id: true,
            userId: true,
            targetMbid: true,
            subject: true,
            metadata: true,
            updatedAt: true,
        },
    });
}

type SubmittedCandidate = Awaited<
    ReturnType<typeof findSubmittedCandidates>
>[number];

function submittedSnapshot(job: SubmittedCandidate) {
    return {
        id: job.id,
        userId: job.userId,
        targetMbid: job.targetMbid,
        type: "album",
        status: "processing",
        updatedAt: job.updatedAt,
        metadata: { equals: job.metadata ?? Prisma.AnyNull },
    };
}

async function findArtistRecoveryCandidates(now: Date) {
    return prisma.downloadJob.findMany({
        where: {
            type: "artist",
            status: "pending",
            cleared: false,
            createdAt: {
                lt: new Date(now.getTime() - ALBUM_DOWNLOAD_RECOVERY_AGE_MS),
            },
            metadata: {
                path: ["queuedVia"],
                equals: ARTIST_DOWNLOAD_EXPANSION_OWNER,
            },
        },
        orderBy: { createdAt: "asc" },
        take: ALBUM_DOWNLOAD_RECOVERY_LIMIT,
        select: {
            id: true,
            userId: true,
            targetMbid: true,
            subject: true,
            metadata: true,
        },
    });
}

type ArtistRecoveryCandidate = Awaited<
    ReturnType<typeof findArtistRecoveryCandidates>
>[number];

function buildArtistRecoveryPayload(
    job: ArtistRecoveryCandidate,
): ArtistDownloadExpansionParams | null {
    const rootFolderPath = readMetadataString(job.metadata, "rootFolderPath");
    if (!rootFolderPath) {
        log.error("Artist expansion recovery metadata is incomplete", {
            jobId: job.id,
        });
        return null;
    }
    return {
        jobId: job.id,
        artistMbid: job.targetMbid,
        artistName:
            readMetadataString(job.metadata, "artistName") ?? job.subject,
        downloadType:
            readMetadataString(job.metadata, "downloadType") === "discovery"
                ? "discovery"
                : "library",
        rootFolderPath,
        userId: job.userId,
    };
}

async function finalizeRecoveredQueueFailure(
    jobId: string,
    submitted?: SubmittedCandidate,
): Promise<void> {
    await prisma.downloadJob.updateMany({
        where: submitted
            ? submittedSnapshot(submitted)
            : {
                  id: jobId,
                  status: "pending",
              },
        data: {
            status: "failed",
            error: "Download failed",
            completedAt: new Date(),
        },
    });
}

type RemovableQueueJob = Readonly<{ remove: () => Promise<void> }>;

async function finalizeRetainedFailedQueueJob(
    jobId: string,
    queueJob: RemovableQueueJob,
    submitted?: SubmittedCandidate,
): Promise<void> {
    try {
        await finalizeRecoveredQueueFailure(jobId, submitted);
        await queueJob.remove();
    } catch {
        log.error("Failed to finalize retained album download queue failure", {
            jobId,
        });
    }
}

async function removeIncoherentQueueJob(
    jobId: string,
    queueJob: RemovableQueueJob,
): Promise<void> {
    try {
        await queueJob.remove();
    } catch {
        log.error("Failed to remove incoherent album download queue job", {
            jobId,
        });
    }
}

async function retainedBullJobHandlesCandidate(
    jobId: string,
    queueJobId: string,
    queue: typeof albumDownloadQueue,
    submitted?: SubmittedCandidate,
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
            // Drop the failed queue entry so recovery can poll the existing transfer.
            if (submitted && hasYoutubeAlbumReceipt(submitted.metadata)) break;
            await finalizeRetainedFailedQueueJob(jobId, queueJob, submitted);
            return true;
    }
    await removeIncoherentQueueJob(jobId, queueJob);
    return false;
}

type AlbumCandidate = Awaited<
    ReturnType<typeof findRecoveryCandidates>
>[number];

function buildAlbumRecoveryPayload(
    job: AlbumCandidate,
): AlbumDownloadDispatchParams {
    return {
        jobId: job.id,
        type: "album",
        mbid: job.targetMbid,
        subject: job.subject,
        artistName: readMetadataString(job.metadata, "artistName"),
        artistMbid: readMetadataString(job.metadata, "artistMbid"),
        albumTitle: readMetadataString(job.metadata, "albumTitle"),
    };
}

async function needsAlbumRecovery(job: AlbumCandidate | SubmittedCandidate) {
    const submitted = "updatedAt" in job ? job : undefined;
    const retained = await retainedBullJobHandlesCandidate(
        job.id,
        albumDownloadQueueJobId(job.id),
        albumDownloadQueue,
        submitted,
    );
    if (retained) return false;
    if (!submitted) return true;
    const active = await prisma.downloadJob.findUnique({
        where: submittedSnapshot(submitted),
        select: { id: true },
    });
    return active?.id === job.id;
}

async function recoverSubmittedAlbums(now: Date): Promise<number> {
    const jobs = await findSubmittedCandidates(now);
    let count = 0;
    for (const job of jobs) {
        if (
            !submittedAlbumSource(job.metadata) ||
            awaitingAlbumReceipt(job.metadata, now.getTime())
        )
            continue;
        if (!(await needsAlbumRecovery(job))) continue;
        await enqueueAlbumDownload(buildAlbumRecoveryPayload(job));
        count++;
    }
    return count;
}

/** Restore lost queue entries for pending work and already submitted albums. */
export async function recoverUnqueuedAlbumDownloads(
    now = new Date(),
): Promise<number> {
    const staleJobs = await findRecoveryCandidates(now);
    for (const job of staleJobs) {
        if (await needsAlbumRecovery(job))
            await enqueueAlbumDownload(buildAlbumRecoveryPayload(job));
    }
    const resumed = await recoverSubmittedAlbums(now);
    return staleJobs.length + resumed;
}

/** Re-enqueue bounded stale artist-expansion jobs with lost Redis admission. */
export async function recoverUnqueuedArtistDownloadExpansions(
    now = new Date(),
): Promise<number> {
    const staleJobs = await findArtistRecoveryCandidates(now);
    for (const job of staleJobs) {
        if (
            await retainedBullJobHandlesCandidate(
                job.id,
                artistDownloadQueueJobId(job.id),
                artistExpansionQueue,
            )
        )
            continue;
        const payload = buildArtistRecoveryPayload(job);
        if (payload) await enqueueArtistDownloadExpansion(payload);
    }
    return staleJobs.length;
}

/** Supervise a fire-and-forget album download enqueue operation. */
export function enqueueAlbumDownloadInBackground(
    params: AlbumDownloadDispatchParams,
): void {
    void enqueueAlbumDownload(params).catch(() => {
        log.error("Album download enqueue failed", {
            jobId: params.jobId,
        });
    });
}

/** Supervise a fire-and-forget artist expansion enqueue operation. */
export function enqueueArtistDownloadExpansionInBackground(
    params: ArtistDownloadExpansionParams,
): void {
    void enqueueArtistDownloadExpansion(params).catch((error) => {
        log.error("Artist download expansion enqueue failed", {
            jobId: params.jobId,
            error,
        });
    });
}
