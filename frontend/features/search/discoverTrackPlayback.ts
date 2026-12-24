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

/** Describe a song for text matching. Null when it needs none or has no artist. */
export function toMatchTarget(
    track: DiscoverResult,
    key: string,
): SearchMatchTarget | null {
    if (!track.artist || track.tidalTrackId || track.youtubeVideoId)
        return null;
    return {
        key,
        artist: track.artist,
        title: track.name,
        album: track.album ?? undefined,
        duration: track.durationSec ?? undefined,
        isrc: track.isrc ?? undefined,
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
