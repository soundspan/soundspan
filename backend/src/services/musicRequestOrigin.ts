/** Tell requests that people made from songs saved from their plays. */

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
