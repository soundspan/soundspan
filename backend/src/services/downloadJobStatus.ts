import { type DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { asPlainObject } from "../utils/plainObject";
import { reconcilableSource } from "./download/providerOwnership";

/** Persisted states used by download jobs. */
export type DownloadJobStatus =
    | "pending"
    | "processing"
    | "completed"
    | "failed"
    | "exhausted"
    | "cancelled";

/** Download-job states that can still perform work. */
export const ACTIVE_DOWNLOAD_JOB_STATUSES: DownloadJobStatus[] = [
    "pending",
    "processing",
];

/** Terminal membership used by download history and notification policy. */
export const TERMINAL_DOWNLOAD_JOB_STATUSES: DownloadJobStatus[] = [
    "completed",
    "failed",
    "exhausted",
];

type DownloadIdentity = Pick<
    DownloadJob,
    "id" | "type" | "userId" | "targetMbid"
>;

/** Apply a worker transition only while the same job is active. */
export async function updateActiveDownload(
    job: DownloadIdentity,
    data: Prisma.DownloadJobUpdateManyMutationInput,
    expectedMetadata?: DownloadJob["metadata"],
): Promise<boolean> {
    const result = await prisma.downloadJob.updateMany({
        where: {
            id: job.id,
            type: job.type,
            targetMbid: job.targetMbid,
            userId: job.userId,
            ...(expectedMetadata === undefined
                ? {}
                : { metadata: { equals: expectedMetadata ?? Prisma.AnyNull } }),
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
        },
        data,
    });
    return result.count === 1;
}

/**
 * Mark the start of a worker attempt before any provider side effect. A queue
 * cancellation can win only while startedAt is null. Bull can redeliver an
 * active attempt, but must skip a missing, terminal or mismatched row.
 * Album workers also check the metadata used to select the processor.
 */
export async function markDownloadAttemptStarted(
    job: DownloadIdentity,
    expectedMetadata?: DownloadJob["metadata"],
): Promise<boolean> {
    return updateActiveDownload(
        job,
        { startedAt: new Date() },
        expectedMetadata,
    );
}

type TrackedJob = Pick<
    DownloadJob,
    "id" | "metadata" | "updatedAt" | "lidarrRef"
>;

/** Recheck a Lidarr snapshot before scheduling work or writing progress. */
export function trackedJobWhere(job: TrackedJob): Prisma.DownloadJobWhereInput {
    return {
        id: job.id,
        status: "processing",
        lidarrRef: job.lidarrRef,
        updatedAt: job.updatedAt,
        ...reconcilableSource(),
    };
}

/** Ignore stale cleanup work when the job, transfer or active processor changed. */
export async function updateTrackedJob(
    job: TrackedJob,
    patch: Prisma.InputJsonObject,
    data: Omit<Prisma.DownloadJobUpdateManyMutationInput, "metadata"> = {},
): Promise<boolean> {
    const result = await prisma.downloadJob.updateMany({
        where: trackedJobWhere(job),
        data: {
            ...data,
            metadata: {
                ...asPlainObject(job.metadata),
                ...patch,
            } as Prisma.InputJsonObject,
        },
    });
    return result.count === 1;
}

/** Complete only still-active matches and return the rows that can trigger follow-up work. */
export async function completeActiveDownloads(
    ids: string[],
    completedAt = new Date(),
    phase: "active" | "processing" = "active",
): Promise<Pick<DownloadJob, "id" | "discoveryBatchId">[]> {
    if (ids.length === 0) return [];
    return prisma.downloadJob.updateManyAndReturn({
        where: {
            id: { in: ids },
            status:
                phase === "processing"
                    ? "processing"
                    : { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            ...reconcilableSource(),
        },
        data: { status: "completed", completedAt, error: null },
        select: { id: true, discoveryBatchId: true },
    });
}

interface CompleteDownloadJobOptions {
    completedAt?: Date;
    data?: Omit<
        Prisma.DownloadJobUpdateInput,
        "status" | "completedAt" | "metadata"
    >;
}

interface FailDownloadJobOptions {
    completedAt?: Date;
    data?: Omit<
        Prisma.DownloadJobUpdateInput,
        "status" | "error" | "completedAt" | "metadata"
    >;
}

type DownloadJobMetadataExtraData = Omit<
    Prisma.DownloadJobUpdateInput,
    "metadata"
>;
type DownloadJobMetadataPatch =
    | Record<string, unknown>
    | ((current: Record<string, unknown>) => Record<string, unknown>);

/**
 * Merge metadata over a caller-provided row snapshot and perform one update.
 *
 * Use this after fetching the download-job row. It avoids another select but
 * trades a fresh read for the caller's snapshot, preserving pre-#746 behavior.
 */
export async function patchDownloadJobMetadataFrom(
    currentMetadata: unknown,
    jobId: string,
    patch: DownloadJobMetadataPatch,
    extraData?: DownloadJobMetadataExtraData,
): Promise<void> {
    const current = asPlainObject(currentMetadata);
    const metadata =
        typeof patch === "function" ? patch(current) : { ...current, ...patch };

    await prisma.downloadJob.update({
        where: { id: jobId },
        data: {
            ...extraData,
            metadata: metadata as Prisma.InputJsonObject,
        },
    });
}

/**
 * Merge metadata into one download job with optional fields in the same write.
 *
 * This helper still performs a non-atomic read-modify-write. It centralizes the
 * operation so a future PostgreSQL JSONB-atomic implementation has one seam.
 */
export async function patchDownloadJobMetadata(
    jobId: string,
    patch: DownloadJobMetadataPatch,
    extraData?: DownloadJobMetadataExtraData,
): Promise<void> {
    const job = await prisma.downloadJob.findUnique({
        where: { id: jobId },
        select: { metadata: true },
    });
    await patchDownloadJobMetadataFrom(job?.metadata, jobId, patch, extraData);
}

/** Mark one download job completed without changing caller-owned metadata. */
export async function completeDownloadJob(
    jobId: string,
    options: CompleteDownloadJobOptions = {},
): Promise<void> {
    await prisma.downloadJob.update({
        where: { id: jobId },
        data: {
            ...options.data,
            status: "completed",
            completedAt: options.completedAt ?? new Date(),
        },
    });
}

/** Mark one download job failed without changing caller-owned metadata. */
export async function failDownloadJob(
    jobId: string,
    error: string,
    options: FailDownloadJobOptions = {},
): Promise<void> {
    await prisma.downloadJob.update({
        where: { id: jobId },
        data: {
            ...options.data,
            status: "failed",
            error,
            completedAt: options.completedAt ?? new Date(),
        },
    });
}
