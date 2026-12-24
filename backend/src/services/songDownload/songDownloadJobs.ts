import type { Prisma } from "@prisma/client";
import {
    type ActiveDownloadJobDatabase,
    type ActiveDownloadJobResult,
    createOrReuseActiveJob,
} from "../download/activeDownloadJob";
import { SONG_DOWNLOAD_QUEUE_OWNER } from "./songDownloadOwnership";
import { type SongTarget, songKey } from "./songKey";
import type { SongUpgradeTarget } from "./songUpgradeTarget";

/** Input for one song download job. */
export interface CreateSongDownloadJobParams {
    userId: string;
    target: SongTarget;
    songTitle?: string;
    artistName?: string;
    albumTitle?: string;
    /** An automatic download never changes a file that is already there. */
    automatic: boolean;
    /** Keep the job out of its owner's Activity list. It runs all the same. */
    hidden?: boolean;
    /** The YouTube copy that a lossless TIDAL download may replace. */
    upgrade?: SongUpgradeTarget;
}

function songSubject(params: CreateSongDownloadJobParams): string {
    const { target, songTitle, artistName } = params;
    if (songTitle)
        return artistName ? `${artistName} - ${songTitle}` : songTitle;
    return target.provider === "tidal"
        ? `TIDAL track ${target.trackId}`
        : `YouTube Music song ${target.videoId}`;
}

function songJobData(
    params: CreateSongDownloadJobParams,
): Prisma.DownloadJobUncheckedCreateInput {
    return {
        userId: params.userId,
        subject: songSubject(params),
        type: "track",
        targetMbid: songKey(params.target),
        status: "pending",
        cleared: params.hidden === true,
        metadata: {
            queuedVia: SONG_DOWNLOAD_QUEUE_OWNER,
            // Naming the provider up front keeps the stale-job sweeper, Lidarr
            // and library-scan reconciliation away from this row for its
            // whole life. Only the song queue may finish it.
            currentSource: params.target.provider,
            downloadType: "library",
            songTitle: params.songTitle,
            artistName: params.artistName,
            albumTitle: params.albumTitle,
            automatic: params.automatic,
            ...params.upgrade,
            statusText: "Queued",
        },
    };
}

/**
 * Create the download job for a song, or reuse the active job that already has
 * it. The caller enqueues a new job after its transaction commits. Inside a
 * caller's transaction a concurrent creation raises P2002 and aborts that
 * transaction, so the caller must run the whole transaction again.
 */
export function createSongDownloadJob(
    params: CreateSongDownloadJobParams,
    database?: ActiveDownloadJobDatabase,
): Promise<ActiveDownloadJobResult> {
    return createOrReuseActiveJob(songJobData(params), database);
}
