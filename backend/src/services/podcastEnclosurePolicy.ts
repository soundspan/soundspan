/** Supported playback category for a podcast enclosure MIME type. */
export type PodcastEnclosureKind = "audio" | "video" | "unsupported";

/** Classification and normalized MIME type for a podcast enclosure. */
export type PodcastEnclosureMimeClassification =
    | Readonly<{
          kind: Exclude<PodcastEnclosureKind, "unsupported">;
          mimeType: string;
      }>
    | Readonly<{ kind: "unsupported" }>;

const SUPPORTED_VIDEO_MIME_TYPES = new Set([
    "video/mp4",
    "video/x-m4v",
    "video/m4v",
    "video/webm",
]);

function normalizeMimeType(mimeType: string): string {
    return mimeType.split(";", 1)[0].trim().toLowerCase();
}

function isLegacyAudioMimeType(mimeType: string): boolean {
    return (
        mimeType.startsWith("audio/") ||
        mimeType.includes("mpeg") ||
        mimeType.includes("mp3") ||
        mimeType.includes("m4a")
    );
}

/**
 * Classifies a podcast enclosure MIME type for browser audio playback.
 * Existing audio matching remains case-sensitive for compatibility.
 */
export function classifyPodcastEnclosureMimeType(
    mimeType?: string,
): PodcastEnclosureMimeClassification {
    if (!mimeType) return { kind: "unsupported" };

    const normalizedMimeType = normalizeMimeType(mimeType);
    if (isLegacyAudioMimeType(mimeType)) {
        return { kind: "audio", mimeType: normalizedMimeType };
    }
    if (SUPPORTED_VIDEO_MIME_TYPES.has(normalizedMimeType)) {
        return { kind: "video", mimeType: normalizedMimeType };
    }
    return { kind: "unsupported" };
}

const DEFAULT_PLAYBACK_TYPE = "audio/mpeg";

/** Media type that episode responses declare. Unsafe or unknown values fall back to MP3. */
export function episodePlaybackType(value: string | null): string {
    if (!value || /[\r\n]/.test(value)) return DEFAULT_PLAYBACK_TYPE;
    const media = classifyPodcastEnclosureMimeType(value);
    if (media.kind === "video") return media.mimeType;
    if (media.kind === "audio" && /^audio\/[a-z0-9.+_-]+$/.test(media.mimeType))
        return media.mimeType;
    return DEFAULT_PLAYBACK_TYPE;
}

const SUFFIX_BY_PLAYBACK_TYPE = new Map([
    ["audio/aac", "aac"],
    ["audio/aacp", "aac"],
    ["audio/flac", "flac"],
    ["audio/x-flac", "flac"],
    ["audio/m4a", "m4a"],
    ["audio/mp4", "m4a"],
    ["audio/x-m4a", "m4a"],
    ["audio/ogg", "ogg"],
    ["audio/opus", "opus"],
    ["audio/wav", "wav"],
    ["audio/x-wav", "wav"],
    ["audio/webm", "webm"],
    ["video/m4v", "m4v"],
    ["video/x-m4v", "m4v"],
    ["video/mp4", "mp4"],
    ["video/webm", "webm"],
]);

/** File suffix that matches the declared playback type. */
export function episodeFileSuffix(value: string | null): string {
    return SUFFIX_BY_PLAYBACK_TYPE.get(episodePlaybackType(value)) ?? "mp3";
}
