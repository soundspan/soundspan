/** Identity of a played track that does not depend on a stored row. */
export type PlayedTrack =
    | { source: "local"; trackId: string }
    | { source: "tidal"; tidalTrackId: number }
    | { source: "youtube"; youtubeVideoId: string };

/**
 * Builds `Play.recordedTrackKey`. The key outlives the referenced track, so it
 * identifies plays of deleted tracks. The backfill migration writes the same
 * format.
 */
export function playTrackKey(track: PlayedTrack): string {
    if (track.source === "tidal") return `tidal:${track.tidalTrackId}`;
    if (track.source === "youtube") return `ytmusic:${track.youtubeVideoId}`;
    return `library:${track.trackId}`;
}

const MAX_STORED_INTEGER = 2 ** 31 - 1;

/** Reads a stored track key back. Returns null for a key of another format. */
export function parsePlayTrackKey(key: string): PlayedTrack | null {
    const separator = key.indexOf(":");
    const id = key.slice(separator + 1);
    if (separator < 0 || id === "") return null;
    const kind = key.slice(0, separator);
    if (kind === "library") return { source: "local", trackId: id };
    if (kind === "ytmusic") return { source: "youtube", youtubeVideoId: id };
    const tidalTrackId = Number(id);
    const isStorable =
        Number.isInteger(tidalTrackId) &&
        tidalTrackId > 0 &&
        tidalTrackId <= MAX_STORED_INTEGER;
    return kind === "tidal" && isStorable
        ? { source: "tidal", tidalTrackId }
        : null;
}
