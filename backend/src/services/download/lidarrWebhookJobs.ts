/** Transactional job matching for Lidarr grabs, completions and failures. */
import type { DownloadJob, Prisma } from "@prisma/client";
import { albumNames, hasAlbumNames, namedDownload } from "./albumIdentity";
import { asPlainObject } from "../../utils/plainObject";
import { ACTIVE_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";
import { hasProviderProcessor, reconcilableSource } from "./providerOwnership";

type Tx = Pick<Prisma.TransactionClient, "downloadJob">;
type AlbumFields = { artistName?: string; albumTitle?: string };
type Transfer = AlbumFields & {
    downloadId: string;
    albumMbid?: string;
    lidarrAlbumId?: number;
};
type Grab = Required<Transfer>;
type Match = { matched: boolean; jobId?: string };
const candidateFields = {
    id: true,
    metadata: true,
    targetMbid: true,
    lidarrRef: true,
    lidarrAlbumId: true,
    subject: true,
    userId: true,
    discoveryBatchId: true,
} as const satisfies Prisma.DownloadJobSelect;
type Candidate = Pick<DownloadJob, keyof typeof candidateFields>;
const DUPLICATE_STATUSES = [...ACTIVE_DOWNLOAD_JOB_STATUSES, "completed"];

function matchNames(jobs: Candidate[], input: AlbumFields) {
    const pair = albumNames(input);
    if (!pair.artist || !pair.album) return;
    const exact = jobs.find((job) => hasAlbumNames(job.metadata, pair));
    if (exact) return exact;
    return jobs.find((job) => {
        const subject = job.subject?.toLowerCase().trim() ?? "";
        return subject.includes(pair.artist) && subject.includes(pair.album);
    });
}

function matchMbid(jobs: Candidate[], albumMbid?: string) {
    if (typeof albumMbid !== "string" || !albumMbid.trim()) return;
    return (
        jobs.find((job) => job.targetMbid === albumMbid) ??
        jobs.find((job) => asPlainObject(job.metadata).lidarrMbid === albumMbid)
    );
}

type GrabMatch = { job: Candidate; certain: boolean };

/** Find the job of a grab. A partial name match can be another album. */
function matchGrab(jobs: Candidate[], event: Grab): GrabMatch | undefined {
    const mbid = matchMbid(jobs, event.albumMbid);
    if (mbid) return { job: mbid, certain: true };
    if (event.lidarrAlbumId > 0) {
        const album = jobs.find(
            (job) =>
                job.lidarrAlbumId === event.lidarrAlbumId ||
                asPlainObject(job.metadata).lidarrAlbumId ===
                    event.lidarrAlbumId,
        );
        if (album) return { job: album, certain: true };
    }
    const job = matchNames(jobs, event);
    return (
        job && { job, certain: hasAlbumNames(job.metadata, albumNames(event)) }
    );
}

function matchCompletion(jobs: Candidate[], event: Transfer) {
    const exact = jobs.find((job) => job.lidarrRef === event.downloadId);
    if (exact) return exact;
    if (event.lidarrAlbumId) {
        const album = jobs.find(
            (job) => job.lidarrAlbumId === event.lidarrAlbumId,
        );
        if (album) return album;
    }
    const previous = jobs.find((job) => {
        const ids = asPlainObject(job.metadata).previousDownloadIds;
        return Array.isArray(ids) && ids.includes(event.downloadId);
    });
    return (
        previous ?? matchMbid(jobs, event.albumMbid) ?? matchNames(jobs, event)
    );
}

async function activeCandidates(tx: Tx, unassigned: boolean) {
    return tx.downloadJob.findMany({
        where: {
            // Lidarr transfers albums. A song job of the same album would hide
            // the album job that the event belongs to.
            type: { not: "track" },
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            ...(unassigned ? { lidarrRef: null } : {}),
        },
        select: candidateFields,
    });
}

async function duplicateAlbum(tx: Tx, event: Grab): Promise<boolean> {
    const status = { in: DUPLICATE_STATUSES };
    if (event.albumMbid) {
        const existing = await tx.downloadJob.findFirst({
            where: { targetMbid: event.albumMbid, status },
            select: { id: true },
        });
        if (existing) return true;
    }
    return !!(await namedDownload(tx, event, { status }));
}

/** A job that only follows a grab of Lidarr never owns a transfer. */
const AUTO_GRAB_SOURCE = "lidarr-auto-grab";

async function attachGrab(
    tx: Tx,
    { job, certain }: GrabMatch,
    event: Grab,
    now: Date,
) {
    const metadata = asPlainObject(job.metadata);
    const own = certain && metadata.source !== AUTO_GRAB_SOURCE;
    await tx.downloadJob.update({
        where: { id: job.id },
        data: {
            status: "processing",
            lidarrRef: event.downloadId,
            // The ids of a doubtful match would make its next grab look exact.
            ...(certain && {
                lidarrAlbumId: event.lidarrAlbumId,
                targetMbid: job.targetMbid || event.albumMbid,
            }),
            metadata: {
                ...metadata,
                downloadId: event.downloadId,
                ownDownloadId: own ? event.downloadId : null,
                ...(certain && { lidarrMbid: event.albumMbid }),
                grabbedAt: now.toISOString(),
            },
        },
    });
    return { matched: true, jobId: job.id };
}

async function trackAutoGrab(tx: Tx, event: Grab, now: Date): Promise<Match> {
    if (await duplicateAlbum(tx, event)) return { matched: false };
    const recent = await tx.downloadJob.findFirst({
        where: { type: "artist", status: { in: DUPLICATE_STATUSES } },
        orderBy: { createdAt: "desc" },
        select: { userId: true },
    });
    if (!recent?.userId) return { matched: false };
    const { artistName, albumTitle, albumMbid, downloadId, lidarrAlbumId } =
        event;
    const created = await tx.downloadJob.create({
        data: {
            userId: recent.userId,
            subject: `${artistName} - ${albumTitle}`,
            type: "album",
            targetMbid: albumMbid,
            status: "processing",
            lidarrRef: downloadId,
            lidarrAlbumId,
            attempts: 1,
            metadata: {
                artistName,
                albumTitle,
                downloadId,
                grabbedAt: now.toISOString(),
                source: AUTO_GRAB_SOURCE,
            },
        },
        select: { id: true },
    });
    return { matched: true, jobId: created.id };
}

function byTransfer(downloadId: string): Prisma.DownloadJobWhereInput {
    return {
        OR: [
            { lidarrRef: downloadId },
            { metadata: { path: ["downloadId"], equals: downloadId } },
            { metadata: { path: ["completedDownloadId"], equals: downloadId } },
        ],
    };
}

/**
 * Whether soundspan requested a transfer. Lidarr also downloads what people
 * request there, and removing such a transfer would delete their data. So the
 * job must still run, and a grab must have matched it exactly. A torrent that
 * somebody loads again later has the same id as before.
 */
export async function isOwnTransfer(
    tx: Tx,
    downloadId: string | undefined,
): Promise<boolean> {
    if (!downloadId) return false;
    const job = await tx.downloadJob.findFirst({
        where: {
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            OR: [
                { metadata: { path: ["ownDownloadId"], equals: downloadId } },
                {
                    metadata: {
                        path: ["previousDownloadIds"],
                        array_contains: downloadId,
                    },
                },
            ],
        },
        select: { id: true },
    });
    return job !== null;
}

/** Bind a grab once. Preserve an inferred origin when no eligible job matches. */
export async function recordLidarrGrab(
    tx: Tx,
    event: Grab,
    now: Date,
): Promise<Match> {
    const existing = await tx.downloadJob.findFirst({
        where: byTransfer(event.downloadId),
        select: { id: true },
    });
    if (existing) return { matched: true, jobId: existing.id };
    const match = matchGrab(await activeCandidates(tx, true), event);
    if (match && hasProviderProcessor(match.job.metadata))
        return { matched: false };
    if (match) return attachGrab(tx, match, event, now);
    return trackAutoGrab(tx, event, now);
}

type Completion = {
    jobId?: string;
    batchId?: string;
    downloadBatchId?: string;
    spotifyImportJobId?: string;
    notify?: { userId: string; subject: string; artistId: unknown };
};

function completion(job: Candidate): Completion {
    const metadata = asPlainObject(job.metadata);
    return {
        jobId: job.id,
        batchId: job.discoveryBatchId || undefined,
        downloadBatchId:
            typeof metadata.batchId === "string" ? metadata.batchId : undefined,
        spotifyImportJobId:
            typeof metadata.spotifyImportJobId === "string"
                ? metadata.spotifyImportJobId
                : undefined,
    };
}

async function completeDuplicates(
    tx: Tx,
    jobs: Candidate[],
    job: Candidate,
    completedAt: Date,
) {
    const pair = albumNames(job.metadata);
    if (!pair.artist || !pair.album) return;
    const ids = jobs
        .filter(
            (other) =>
                other.id !== job.id &&
                !hasProviderProcessor(other.metadata) &&
                hasAlbumNames(other.metadata, pair),
        )
        .map((other) => other.id);
    if (!ids.length) return;
    const updated = await tx.downloadJob.updateMany({
        where: {
            id: { in: ids },
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            ...reconcilableSource(),
        },
        data: { status: "completed", completedAt, error: null },
    });
    if (updated.count !== ids.length)
        throw new Error("Download matches changed during completion");
}

/** Return post-commit work only for a newly completed download. */
export async function recordLidarrCompletion(
    tx: Tx,
    event: Transfer,
    completedAt: Date,
): Promise<Completion> {
    const completed = await tx.downloadJob.findFirst({
        where: { ...byTransfer(event.downloadId), status: "completed" },
        select: candidateFields,
    });
    if (completed) return completion(completed);
    const jobs = await activeCandidates(tx, false);
    const job = matchCompletion(jobs, event);
    if (!job || hasProviderProcessor(job.metadata)) return {};
    await completeDuplicates(tx, jobs, job, completedAt);
    const metadata = asPlainObject(job.metadata);
    await tx.downloadJob.update({
        where: { id: job.id },
        data: {
            status: "completed",
            completedAt,
            error: null,
            metadata: {
                ...metadata,
                completedDownloadId: event.downloadId,
                completedAt: completedAt.toISOString(),
            },
        },
    });
    return {
        ...completion(job),
        notify: {
            userId: job.userId,
            subject: job.subject,
            artistId: metadata.artistId,
        },
    };
}

const FAILURE_DEDUP_WINDOW_MS = 30_000;

function increment(value: unknown, initial: number): number {
    return typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= initial &&
        value < Number.MAX_SAFE_INTEGER
        ? value + 1
        : initial + 1;
}

function failureMetadata(
    metadata: Record<string, unknown>,
    downloadId: string,
    reason: string,
    now: Date,
) {
    const owned = metadata.ownDownloadId === downloadId;
    const entries = metadata.previousDownloadIds;
    const history = Array.isArray(entries)
        ? entries.filter((entry): entry is string => typeof entry === "string")
        : [];
    if (owned && !history.includes(downloadId)) history.push(downloadId);
    const lidarrAttempts = increment(metadata.lidarrAttempts, 1);
    return {
        ...metadata,
        previousDownloadIds: history,
        failureCount: increment(metadata.failureCount, 0),
        lastError: reason,
        lastFailureAt: now.toISOString(),
        lidarrAttempts,
        statusText: `Lidarr #${lidarrAttempts}`,
    };
}

async function failureCandidate(tx: Tx, transfer: Transfer) {
    const exact = await tx.downloadJob.findFirst({
        where: byTransfer(transfer.downloadId),
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, metadata: true, lidarrRef: true },
    });
    if (exact || !transfer.albumMbid) return exact;
    return tx.downloadJob.findFirst({
        where: {
            targetMbid: transfer.albumMbid,
            status: { in: [...ACTIVE_DOWNLOAD_JOB_STATUSES, "cancelled"] },
        },
        select: { id: true, status: true, metadata: true, lidarrRef: true },
        orderBy: { createdAt: "desc" },
    });
}

/** Ignore stale and cross-provider failures without cleaning up the other transfer. */
export async function recordLidarrFailure(
    tx: Tx,
    event: Transfer,
    reason: string,
    now: Date,
) {
    const job = await failureCandidate(tx, event);
    if (!job) return { kind: "untracked" } as const;
    if (
        job.status !== "processing" ||
        hasProviderProcessor(job.metadata) ||
        (job.lidarrRef && job.lidarrRef !== event.downloadId)
    )
        return { kind: "ignored" } as const;
    const metadata = asPlainObject(job.metadata);
    if (
        typeof metadata.lastFailureAt === "string" &&
        now.getTime() - Date.parse(metadata.lastFailureAt) <
            FAILURE_DEDUP_WINDOW_MS
    ) {
        return { kind: "duplicate", jobId: job.id } as const;
    }
    await tx.downloadJob.update({
        where: { id: job.id },
        data: {
            lidarrRef: null,
            metadata: failureMetadata(metadata, event.downloadId, reason, now),
        },
    });
    return { kind: "retry", jobId: job.id } as const;
}
