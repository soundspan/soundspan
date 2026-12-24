import type { StreamingService } from "@/lib/api/settings";
import type { RemoteBadgeSource } from "@/components/ui/RemoteSourceBadges";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import type { SearchMatchTarget } from "./hooks/useSearchTrackMatches";
import type { DiscoverResult } from "./types";

/**
 * Pick the streaming copy that the search itself found. The admin's playback
 * order decides when both services have the song. Null when neither has it.
 */
export function ownStreamingMatch(
    track: DiscoverResult,
    order: readonly StreamingService[],
): SearchProviderMatch | null {
    const duration = track.durationSec ?? undefined;
    for (const service of order) {
        if (service === "tidal" && track.tidalTrackId)
            return {
                source: "tidal",
                tidalTrackId: track.tidalTrackId,
                duration,
            };
        if (service === "ytmusic" && track.youtubeVideoId)
            return {
                source: "youtube",
                youtubeVideoId: track.youtubeVideoId,
                duration,
            };
    }
    return null;
}

const SERVICE_OF = { tidal: "tidal", youtube: "ytmusic" } as const;

/**
 * Describe a song for text matching. It asks only the services that come before
 * the one that the search found it on. Null when there are none, or when the
 * song has no artist.
 */
export function toMatchTarget(
    track: DiscoverResult,
    key: string,
    order: readonly StreamingService[],
): SearchMatchTarget | null {
    const own = ownStreamingMatch(track, order);
    const services = own
        ? order.slice(0, order.indexOf(SERVICE_OF[own.source]))
        : order;
    if (!track.artist || services.length === 0) return null;
    return {
        key,
        artist: track.artist,
        title: track.name,
        album: track.album ?? undefined,
        duration: track.durationSec ?? undefined,
        isrc: track.isrc ?? undefined,
        services,
        isPlayable: own !== null,
    };
}

/** List the services that a row plays from, for its badges. */
export function streamingSources(
    track: DiscoverResult,
    match: SearchProviderMatch | null,
): RemoteBadgeSource[] {
    const sources = new Set<RemoteBadgeSource>();
    if (track.tidalTrackId) sources.add("tidal");
    if (track.youtubeVideoId) sources.add("youtube");
    if (match) sources.add(match.source);
    return [...sources];
}

/** Build the player track for a song, with its streaming copy when it has one. */
export function toDiscoverPlaybackTrack(
    track: DiscoverResult,
    key: string,
    match: SearchProviderMatch | null,
) {
    return {
        id: key,
        title: track.name,
        artist: { name: track.artist ?? "" },
        album: { title: track.album ?? "" },
        duration: match?.duration ?? track.durationSec ?? 0,
        ...(match && {
            streamSource: match.source,
            ...(match.source === "tidal"
                ? { tidalTrackId: match.tidalTrackId }
                : { youtubeVideoId: match.youtubeVideoId }),
        }),
    };
}
