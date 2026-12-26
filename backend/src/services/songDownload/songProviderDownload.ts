import { OutdatedSidecarError } from "../download/outdatedSidecar";
import { TidalTrackRefusedError } from "../download/tidalTrackTransfer";
import type { YtSongDownloadJobStatus } from "../download/youtubeSongTransfer";
import { tidalService } from "../tidal";
import {
    watchYouTubeDownloadJobUntilTerminal,
    youtubeDownloadService,
} from "../youtubeDownload";
import {
    providerDiagnostic,
    SongDownloadError,
    type SongDownloadFailure,
} from "./songDownloadError";
import type { SongFile } from "./songFile";
import type { SongTarget } from "./songKey";

const YOUTUBE_SONG_TIMEOUT_MS = 30 * 60_000;
// These answers reject the request itself, so the same request fails again.
// A TIDAL 400 also covers temporary TIDAL API errors and stays retryable.
const REJECTED_TIDAL_STATUSES = [404, 422];
const REJECTED_YOUTUBE_STATUSES = [400, 404, 422];

const REFUSAL_FAILURES = {
    lossless_unavailable: "Song is not available in lossless quality",
    not_a_catalog_song: "Video is not a song on YouTube Music",
    no_safe_publish: "The music folder cannot add files safely",
} as const satisfies Record<string, SongDownloadFailure>;

const OUTDATED_FAILURES = {
    TIDAL: "The TIDAL sidecar needs an update",
    "YouTube Music": "The YouTube Music sidecar needs an update",
} as const satisfies Record<
    OutdatedSidecarError["service"],
    SongDownloadFailure
>;

/** Rules for one song download. */
export interface SongDownloadOptions {
    /**
     * An automatic download is refused on filesystems without a safe way to
     * publish. No download changes an existing file.
     */
    automatic: boolean;
    /** Refuse a TIDAL stream below lossless quality. */
    requireLossless?: boolean;
}

function requestFailure(
    failure: SongDownloadFailure,
    error: unknown,
    rejectedStatuses: readonly number[],
): SongDownloadError {
    if (error instanceof OutdatedSidecarError)
        return new SongDownloadError(OUTDATED_FAILURES[error.service], false);
    const diagnostic = providerDiagnostic(error);
    const rejected =
        diagnostic.httpStatus !== undefined &&
        rejectedStatuses.includes(diagnostic.httpStatus);
    return new SongDownloadError(failure, !rejected, diagnostic);
}

async function downloadTidalSong(
    trackId: number,
    { automatic, requireLossless = false }: SongDownloadOptions,
): Promise<SongFile> {
    try {
        return await (automatic || requireLossless
            ? tidalService.saveSong(trackId, { requireLossless })
            : tidalService.downloadTrack(trackId));
    } catch (error) {
        if (error instanceof TidalTrackRefusedError)
            throw new SongDownloadError(REFUSAL_FAILURES[error.reason], false);
        throw requestFailure(
            "TIDAL download failed",
            error,
            REJECTED_TIDAL_STATUSES,
        );
    }
}

async function startYoutubeSong(videoId: string): Promise<string> {
    try {
        return (await youtubeDownloadService.startSongDownload(videoId)).jobId;
    } catch (error) {
        throw requestFailure(
            "YouTube Music download failed",
            error,
            REJECTED_YOUTUBE_STATUSES,
        );
    }
}

async function downloadYoutubeSong(videoId: string): Promise<SongFile> {
    const transferId = await startYoutubeSong(videoId);
    let last: YtSongDownloadJobStatus | undefined;
    const outcome = await watchYouTubeDownloadJobUntilTerminal(
        transferId,
        async (id) =>
            (last = await youtubeDownloadService.getSongDownloadJobStatus(
                id,
                videoId,
            )),
        { timeoutMs: YOUTUBE_SONG_TIMEOUT_MS },
    );
    if (outcome === "completed" && last?.relativePath)
        return {
            relativePath: last.relativePath,
            existingFile: last.existingFile,
            quality: null,
        };
    if (outcome === "failed" && last?.refusal)
        throw new SongDownloadError(REFUSAL_FAILURES[last.refusal], false);
    throw new SongDownloadError("YouTube Music download failed", true, {
        code: `transfer_${outcome}`,
    });
}

/** Download one song through its provider. Rejects with SongDownloadError. */
export function downloadSong(
    target: SongTarget,
    options: SongDownloadOptions,
): Promise<SongFile> {
    return target.provider === "tidal"
        ? downloadTidalSong(target.trackId, options)
        : downloadYoutubeSong(target.videoId);
}
