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
