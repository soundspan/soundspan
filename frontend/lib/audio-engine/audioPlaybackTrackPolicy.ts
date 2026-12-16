import type { api } from "@/lib/api";
import {
    normalizeCanonicalMediaProviderIdentity,
    toAudioEngineSourceType,
    type AudioEngineSourceType,
    type CanonicalMediaProviderIdentity,
    type CanonicalMediaSource,
} from "@soundspan/media-metadata-contract";

/** Provider fields used to resolve the direct playback source. */
export interface RuntimeProviderTrack {
    mediaSource?: CanonicalMediaSource;
    provider?: CanonicalMediaProviderIdentity;
    streamSource?: "local" | "peer" | "tidal" | "youtube" | "youtube-direct";
    tidalTrackId?: number;
    youtubeVideoId?: string;
    youtubeAudioFormat?: "mp4" | "webm";
}

interface QueueMedia extends RuntimeProviderTrack {
    id: string;
    itemType?: string;
    filePath?: string | null;
}

type StreamUrls = Pick<
    typeof api,
    | "getStreamUrl"
    | "getTidalStreamUrl"
    | "getYtMusicStreamUrl"
    | "getYouTubeStreamUrl"
>;

/** Route used by an active YouTube Music load, without the stream URL or access token. */
export interface YouTubeMusicRoute {
    videoId: string;
    usePublic: boolean;
}

/** Selects the same route for playback, gapless preload and track-end preload. */
export function selectTrackStream(
    track: RuntimeProviderTrack & { id: string },
    youtubeLinked: boolean,
    urls: StreamUrls,
): { url: string; youtube?: YouTubeMusicRoute } {
    const { streamSource, tidalTrackId, youtubeVideoId } = track;
    if (streamSource === "tidal" && tidalTrackId) {
        return { url: urls.getTidalStreamUrl(tidalTrackId) };
    }
    if (streamSource === "youtube" && youtubeVideoId) {
        const usePublic = !youtubeLinked;
        return {
            url: urls.getYtMusicStreamUrl(youtubeVideoId, undefined, usePublic),
            youtube: { videoId: youtubeVideoId, usePublic },
        };
    }
    if (streamSource === "youtube-direct" && youtubeVideoId) {
        return { url: urls.getYouTubeStreamUrl(youtubeVideoId) };
    }
    // Peers use the library endpoint for stream-time fallback.
    return { url: urls.getStreamUrl(track.id) };
}

/** Resolves the next music item eligible for gapless preload. */
export function getNextTrackInfo(
    queue: QueueMedia[],
    currentIndex: number,
    isShuffle: boolean,
    shuffleIndices: number[],
    repeatMode: "off" | "one" | "all",
): QueueMedia | null {
    if (queue.length === 0) return null;

    let nextIndex: number;
    if (isShuffle) {
        const currentShufflePos = shuffleIndices.indexOf(currentIndex);
        if (currentShufflePos < shuffleIndices.length - 1) {
            nextIndex = shuffleIndices[currentShufflePos + 1];
        } else if (repeatMode === "all") {
            nextIndex = shuffleIndices[0];
        } else {
            return null;
        }
    } else {
        if (currentIndex < queue.length - 1) {
            nextIndex = currentIndex + 1;
        } else if (repeatMode === "all") {
            nextIndex = 0;
        } else {
            return null;
        }
    }

    const nextItem = queue[nextIndex] || null;
    // Mixed-media queue: only music tracks can be preloaded gaplessly.
    if (!nextItem || nextItem.itemType === "episode") return null;
    return nextItem;
}

/** Resolves the direct engine source type from canonical provider metadata. */
export function resolveDirectTrackSourceType(
    track: RuntimeProviderTrack,
): AudioEngineSourceType {
    const provider = normalizeCanonicalMediaProviderIdentity({
        mediaSource: track.mediaSource,
        providerTrackId: track.provider?.providerTrackId,
        tidalTrackId: track.provider?.tidalTrackId ?? track.tidalTrackId,
        youtubeVideoId: track.provider?.youtubeVideoId ?? track.youtubeVideoId,
        streamSource: track.streamSource,
    });
    return toAudioEngineSourceType(provider.source);
}

/** Classifies retryable transport and source-availability failures. */
export function isLikelyTransientStreamError(error: unknown): boolean {
    const message = (
        error instanceof Error ? error.message : String(error || "")
    )
        .toLowerCase()
        .trim();
    if (!message) return false;

    return (
        message.includes("network") ||
        message.includes("timeout") ||
        message.includes("aborted") ||
        message.includes("interrupted") ||
        message.includes("socket hang up") ||
        message.includes("connection reset") ||
        message.includes("failed to fetch") ||
        message.includes("media_err_network") ||
        message.includes("not ready") ||
        message.includes("being prepared") ||
        message.includes("temporarily unavailable") ||
        message.includes("source unavailable") ||
        message.includes("503") ||
        message.includes("502") ||
        message.includes("504")
    );
}

/** Keep the recovery hints used by the player without forwarding raw stream errors. */
export function streamFailureHint(error: unknown): string | null {
    const detail = error instanceof Error ? error.message : error;
    if (typeof detail !== "string") return null;
    if (detail.includes("network") || detail.includes("MEDIA_ERR_NETWORK"))
        return "network error";
    return isLikelyTransientStreamError(detail)
        ? "temporarily unavailable"
        : null;
}
