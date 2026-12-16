/** Quality names supported by the YouTube Music sidecar. */
export type YtMusicStreamQuality = "low" | "medium" | "high" | "lossless";

/**
 * Normalize user-provided or stored quality values to sidecar query values.
 * Accepts both persisted uppercase settings and lowercase request values.
 */
export const normalizeYtMusicStreamQuality = (
    quality: string | null | undefined,
): YtMusicStreamQuality | undefined => {
    const normalized = quality?.trim().toLowerCase();
    if (
        normalized === "low" ||
        normalized === "medium" ||
        normalized === "high" ||
        normalized === "lossless"
    ) {
        return normalized;
    }
    return undefined;
};

/** Match the video identifier accepted by the YouTube Music stream sidecar. */
export function requireYoutubeVideoId(value: unknown): string {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(value)) {
        throw new Error("YouTube stream requires youtubeVideoId");
    }
    return value;
}

/** Reject an invalid mapping before any playback or authentication request. */
export function requireTidalTrackId(value: unknown): number {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0
    ) {
        throw new Error("Invalid TIDAL track ID");
    }
    return value;
}
