/** TIDAL streaming and matching accept positive integer track IDs. */
export function isTidalId(id: unknown): id is number {
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

/** Match the video ID format required by YouTube Music playback and metadata. */
export function isVideoId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{11}$/.test(value);
}
