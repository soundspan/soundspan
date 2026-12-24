/** Review of song requests that finished plays made. */
import type { MusicRequest, Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import type { ApprovalResult } from "./musicRequestService";
import { createSongDownloadJob } from "./songDownload/songDownloadJobs";
import { parseSongKey, type SongTarget } from "./songDownload/songKey";
import {
    readUpgradeTarget,
    type SongUpgradeTarget,
} from "./songDownload/songUpgradeTarget";

/** Origin of a request: a person asked, or a finished play did. */
export const MUSIC_REQUEST_ORIGINS = ["user", "play"] as const;
/** Persisted request origin accepted by list filtering. */
export type MusicRequestOrigin = (typeof MUSIC_REQUEST_ORIGINS)[number];

/** Whether a finished play made this request. Its listener stays private. */
export function isPlayRequest(request: { origin: string }): boolean {
    return request.origin === "play";
}

/** Whether a request asks for one song instead of an album. */
export function isSongRequest(request: { type: string }): boolean {
    return request.type === "track";
}

/** Hide who played a song from everybody who reviews requests. */
export function withoutListener<T extends { origin: string; userId: string }>(
    request: T,
): Omit<T, "userId"> & { userId: string | null } {
    return isPlayRequest(request) ? { ...request, userId: null } : request;
}

function isP2002(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
    );
}

class RequestChanged extends Error {}
class OpenRequestExists extends Error {}

interface SongApproval {
    adminId: string;
    request: MusicRequest;
    target: SongTarget;
    upgrade: SongUpgradeTarget | null;
}

async function markApproved(
    transaction: Prisma.TransactionClient,
    { adminId, request }: SongApproval,
): Promise<void> {
    const { count } = await transaction.musicRequest
        .updateMany({
            where: { id: request.id, status: request.status },
            data: {
                status: "approved",
                reviewedById: adminId,
                reviewedAt: new Date(),
            },
        })
        .catch((error: unknown) => {
            throw isP2002(error) ? new OpenRequestExists() : error;
        });
    if (count === 0) throw new RequestChanged();
}

function approveWithSongJob(approval: SongApproval): Promise<ApprovalResult> {
    const { adminId, request, target, upgrade } = approval;
    return prisma.$transaction(async (transaction) => {
        await markApproved(transaction, approval);
        const { job, duplicate } = await createSongDownloadJob(
            {
                userId: adminId,
                target,
                songTitle: request.trackTitle ?? undefined,
                artistName: request.artistName,
                albumTitle: request.albumTitle,
                automatic: true,
                hidden: true,
                upgrade: upgrade ?? undefined,
            },
            transaction,
        );
        const updated = await transaction.musicRequest.update({
            where: { id: request.id },
            data: { downloadJobId: job.id },
        });
        return {
            kind: "updated",
            request: updated,
            duplicate,
            dispatch: duplicate ? null : { type: "track", jobId: job.id },
        };
    });
}

/** Carry the upgrade over. The new job checks again whether it still applies. */
async function loadPriorUpgrade(
    downloadJobId: string | null,
): Promise<SongUpgradeTarget | null> {
    if (!downloadJobId) return null;
    const job = await prisma.downloadJob.findUnique({
        where: { id: downloadJobId },
        select: { metadata: true },
    });
    return readUpgradeTarget(job?.metadata);
}

/** Approve a reviewable song request with a new song download, never an album. */
export async function approveSongRequest(
    adminId: string,
    request: MusicRequest,
): Promise<ApprovalResult> {
    const target = parseSongKey(request.rgMbid);
    if (!target) return { kind: "conflict", reason: "not_reviewable" };
    const upgrade = await loadPriorUpgrade(request.downloadJobId);
    const approval = { adminId, request, target, upgrade };
    try {
        // A song job created at the same moment aborts the first transaction.
        // The second one finds that job and joins it.
        return await approveWithSongJob(approval).catch((error: unknown) => {
            if (!isP2002(error)) throw error;
            return approveWithSongJob(approval);
        });
    } catch (error) {
        if (error instanceof OpenRequestExists)
            return { kind: "conflict", reason: "open_request_exists" };
        if (error instanceof RequestChanged)
            return { kind: "conflict", reason: "not_reviewable" };
        throw error;
    }
}
