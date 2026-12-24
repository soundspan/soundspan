import { parsePlayTrackKey, playTrackKey } from "../playTrackKey";

/** One provider song that soundspan can download on its own. */
export type SongTarget =
    | { provider: "tidal"; trackId: number }
    | { provider: "youtube"; videoId: string };

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Build the target key stored on song download jobs and song requests. */
export function songKey(target: SongTarget): string {
    return target.provider === "tidal"
        ? playTrackKey({ source: "tidal", tidalTrackId: target.trackId })
        : playTrackKey({ source: "youtube", youtubeVideoId: target.videoId });
}

function toSongTarget(key: string): SongTarget | null {
    const track = parsePlayTrackKey(key);
    if (track?.source === "tidal")
        return { provider: "tidal", trackId: track.tidalTrackId };
    if (track?.source === "youtube" && VIDEO_ID.test(track.youtubeVideoId))
        return { provider: "youtube", videoId: track.youtubeVideoId };
    return null;
}

/**
 * Read a stored target key. Only the exact spelling that `songKey` writes is
 * accepted, because the active-job index compares keys as text.
 */
export function parseSongKey(key: string): SongTarget | null {
    const target = toSongTarget(key);
    return target && songKey(target) === key ? target : null;
}
