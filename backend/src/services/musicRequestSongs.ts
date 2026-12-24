/** Review of song requests that finished plays made. */
import type { MusicRequest, Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { getSystemSettings } from "../utils/systemSettings";
import type { ApprovalResult } from "./musicRequestService";
import { createSongDownloadJob } from "./songDownload/songDownloadJobs";
import { parseSongKey, type SongTarget } from "./songDownload/songKey";
import { knownName } from "./songDownload/songNames";
import type { SongUpgradeTarget } from "./songDownload/songUpgradeTarget";
import {
    checkTidalSong,
    checkYoutubePresence,
} from "./songSave/libraryDecision";
import type { ProviderSong } from "./songSave/libraryPresence";
import { toTidalSong, toYoutubeSong } from "./songSave/providerSong";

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
    song: ProviderSong;
    upgrade: SongUpgradeTarget | null;
}

async function review(
    transaction: Pick<Prisma.TransactionClient, "musicRequest">,
    status: "approved" | "fulfilled",
    { adminId, request }: Pick<SongApproval, "adminId" | "request">,
): Promise<void> {
    const { count } = await transaction.musicRequest
        .updateMany({
            where: { id: request.id, status: request.status },
            data: {
                status,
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
    const { adminId, request, target, song, upgrade } = approval;
    return prisma.$transaction(async (transaction) => {
        await review(transaction, "approved", approval);
        const { job, duplicate } = await createSongDownloadJob(
            {
                userId: adminId,
                target,
                songTitle: song.title,
                artistName: song.artist,
                albumTitle: song.album ?? undefined,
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

/** Describe the song from its provider row, else from the request itself. */
async function loadRequestedSong(
    request: MusicRequest,
    target: SongTarget,
): Promise<ProviderSong> {
    const row =
        target.provider === "tidal"
            ? await prisma.trackTidal.findUnique({
                  where: { tidalId: target.trackId },
              })
            : await prisma.trackYtMusic.findUnique({
                  where: { videoId: target.videoId },
              });
    const requested = {
        title: request.trackTitle ?? request.albumTitle,
        artist: request.artistName,
        album: knownName(request.albumTitle) ?? null,
    };
    if (!row) return { ...requested, duration: null, isrc: null, row: null };
    const stored = "tidalId" in row ? toTidalSong(row) : toYoutubeSong(row);
    // A YouTube request holds the catalog's names, which beat the video's.
    return target.provider === "tidal" && stored
        ? stored
        : {
              ...requested,
              duration: stored?.duration ?? null,
              isrc: null,
              row: stored?.row ?? null,
          };
}

async function fulfillWithoutDownload(
    adminId: string,
    request: MusicRequest,
): Promise<ApprovalResult> {
    await review(prisma, "fulfilled", { adminId, request });
    const updated = await prisma.musicRequest.findUnique({
        where: { id: request.id },
    });
    return updated
        ? { kind: "updated", request: updated, duplicate: true, dispatch: null }
        : { kind: "not_found" };
}

async function decideApproval(
    adminId: string,
    request: MusicRequest,
    target: SongTarget,
): Promise<ApprovalResult> {
    const song = await loadRequestedSong(request, target);
    const decision =
        target.provider === "tidal"
            ? await checkTidalSong(song, await getSystemSettings(true))
            : await checkYoutubePresence(song);
    if ("outcome" in decision) return fulfillWithoutDownload(adminId, request);
    const approval = { adminId, request, target, ...decision };
    // A song job created at the same moment aborts the first transaction. The
    // second one finds that job and joins it.
    return approveWithSongJob(approval).catch((error: unknown) => {
        if (!isP2002(error)) throw error;
        return approveWithSongJob(approval);
    });
}

/**
 * Approve a reviewable song request. The library decides again, because it may
 * have changed since the failed attempt: a missing song is downloaded, a
 * YouTube copy may be upgraded, and a present song needs no download.
 */
export async function approveSongRequest(
    adminId: string,
    request: MusicRequest,
): Promise<ApprovalResult> {
    const target = parseSongKey(request.rgMbid);
    if (!target) return { kind: "conflict", reason: "not_reviewable" };
    try {
        return await decideApproval(adminId, request, target);
    } catch (error) {
        if (error instanceof OpenRequestExists)
            return { kind: "conflict", reason: "open_request_exists" };
        if (error instanceof RequestChanged)
            return { kind: "conflict", reason: "not_reviewable" };
        throw error;
    }
}
