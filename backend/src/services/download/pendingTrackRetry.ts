import type { DownloadJob, PlaylistPendingTrack } from "@prisma/client";
import { prisma } from "../../utils/db";
import type { TrackMatch } from "../soulseek";
import {
    completeSoulseekRetry,
    createRetryJob,
    failSoulseekRetry,
    superviseRetry,
} from "./retryJob";

type TrackRetryInput = {
    userId: string;
    playlistId: string;
    pendingTrackId: string;
    priorId?: string;
};
type TrackRetryResult =
    | {
          kind: "missing";
          message: "Playlist not found" | "Pending track not found";
      }
    | { kind: "denied" }
    | {
          kind: "configuration";
          jobId: string;
          message:
              | "Music path not configured"
              | "Soulseek credentials not configured";
      }
    | { kind: "empty"; jobId: string; message: "No matching files found" }
    | { kind: "started"; jobId: string; count: number };

function createTrackJob(
    track: PlaylistPendingTrack,
    { userId, playlistId, pendingTrackId, priorId }: TrackRetryInput,
) {
    return createRetryJob(
        {
            userId,
            subject: `${track.spotifyArtist} - ${track.spotifyTitle}`,
            type: "track",
            targetMbid:
                track.albumMbid ||
                track.artistMbid ||
                `pendingTrack:${track.id}`,
            artistMbid: track.artistMbid,
            status: "processing",
            attempts: 1,
            startedAt: new Date(),
            metadata: {
                downloadType: "pending-track-retry",
                source: "soulseek",
                currentSource: "soulseek",
                playlistId,
                pendingTrackId,
                spotifyArtist: track.spotifyArtist,
                spotifyTitle: track.spotifyTitle,
                spotifyAlbum: track.spotifyAlbum,
                albumMbid: track.albumMbid,
            },
        },
        priorId,
    );
}

function downloadTrack(
    job: DownloadJob,
    userId: string,
    track: PlaylistPendingTrack,
    matches: TrackMatch[],
    musicPath: string,
    provider: typeof import("../soulseek").soulseekService,
): void {
    const {
        spotifyArtist: artist,
        spotifyTitle: title,
        spotifyAlbum: album,
    } = track;
    const folder = album === "Unknown Album" ? artist : album;
    superviseRetry(
        job.id,
        () =>
            provider.downloadBestMatch(
                artist,
                title,
                folder,
                matches,
                musicPath,
            ),
        (result) =>
            result.success
                ? completeSoulseekRetry(job, userId, "retry-pending-track", {
                      filePath: result.filePath,
                  })
                : failSoulseekRetry(job.id, "Download failed"),
        "Download exception",
    );
}

async function searchTrack(
    job: DownloadJob,
    userId: string,
    track: PlaylistPendingTrack,
): Promise<TrackRetryResult> {
    const { getSystemSettings } = await import("../../utils/systemSettings");
    const settings = await getSystemSettings();
    const jobId = job.id;
    if (!settings?.musicPath)
        return {
            kind: "configuration",
            jobId,
            message: "Music path not configured",
        };
    if (!settings.soulseekUsername || !settings.soulseekPassword)
        return {
            kind: "configuration",
            jobId,
            message: "Soulseek credentials not configured",
        };
    const { soulseekService } = await import("../soulseek");
    const { found, allMatches } = await soulseekService.searchTrack(
        track.spotifyArtist,
        track.spotifyTitle,
    );
    if (!found || allMatches.length === 0)
        return { kind: "empty", jobId, message: "No matching files found" };
    downloadTrack(
        job,
        userId,
        track,
        allMatches,
        settings.musicPath,
        soulseekService,
    );
    return { kind: "started", jobId, count: allMatches.length };
}

/** Authorize the playlist and its pending track before launching a shared retry. */
export async function retryPendingTrack(
    input: TrackRetryInput,
): Promise<TrackRetryResult> {
    const { userId, playlistId, pendingTrackId } = input;
    const playlist = await prisma.playlist.findUnique({
        where: { id: playlistId },
        select: { userId: true },
    });
    if (!playlist) return { kind: "missing", message: "Playlist not found" };
    if (playlist.userId !== userId) return { kind: "denied" };
    const track = await prisma.playlistPendingTrack.findUnique({
        where: { id: pendingTrackId, playlistId },
    });
    if (!track) return { kind: "missing", message: "Pending track not found" };
    const job = await createTrackJob(track, input);
    let result: TrackRetryResult;
    try {
        result = await searchTrack(job, userId, track);
    } catch (error) {
        await failSoulseekRetry(job.id, "Download exception");
        throw error;
    }
    if (result.kind === "configuration" || result.kind === "empty")
        await failSoulseekRetry(job.id, result.message);
    return result;
}
