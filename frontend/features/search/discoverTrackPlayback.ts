import type { Track } from "@/lib/audio-state-context";
import type { StreamingService } from "@/lib/api/settings";
import { getArtistRouteParam } from "@/utils/artistRoute";
import { resolvePreferenceTrackId } from "@/lib/trackRef";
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
    const factsOf = (source: SearchProviderMatch["source"]) => ({
        source,
        duration: (track.copies?.[source] ?? track).durationSec ?? undefined,
        copy: track.copies?.[source],
    });
    for (const service of order) {
        if (service === "tidal" && track.tidalTrackId)
            return { ...factsOf("tidal"), tidalTrackId: track.tidalTrackId };
        if (service === "ytmusic" && track.youtubeVideoId)
            return {
                ...factsOf("youtube"),
                youtubeVideoId: track.youtubeVideoId,
            };
    }
    return null;
}

const SERVICE_OF = { tidal: "tidal", youtube: "ytmusic" } as const;

/** Report whether a row plays in place. Other rows open the artist page. */
export function isPlayableRow(
    track: DiscoverResult,
    match: SearchProviderMatch | null,
): boolean {
    return track.libraryTrack !== undefined || match !== null;
}

/** Link to the artist of an external song. Null when the song names none. */
export function discoverArtistHref(track: DiscoverResult): string | null {
    if (!track.artist) return null;
    const routeParam =
        getArtistRouteParam(
            { name: track.artist },
            { preferLibraryId: false },
        ) || encodeURIComponent(track.artist);
    return `/artist/${routeParam}`;
}

/**
 * Describe a song for text matching. It asks only the services that come before
 * the one that the search found it on. Null when there are none, when the song
 * has no artist, or when the library has it.
 */
export function toMatchTarget(
    track: DiscoverResult,
    key: string,
    order: readonly StreamingService[],
): SearchMatchTarget | null {
    if (track.libraryTrack) return null;
    const own = ownStreamingMatch(track, order);
    const services = own
        ? order.slice(0, order.indexOf(SERVICE_OF[own.source]))
        : order;
    if (!track.artist || services.length === 0) return null;
    return {
        key,
        artist: track.artist,
        title: track.name,
        duration: track.durationSec ?? undefined,
        isrc: track.isrc ?? undefined,
        services,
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

/**
 * Build the player track for a song: the library's own track, or the streaming
 * copy when the song has one.
 * Playlists save these facts for every listener, so they must be the copy's.
 */
export function toDiscoverPlaybackTrack(
    track: DiscoverResult,
    key: string,
    match: SearchProviderMatch | null,
): Track {
    if (track.libraryTrack) return track.libraryTrack;
    const shown = {
        title: track.name,
        artist: track.artist ?? "",
        album: track.album ?? null,
    };
    const { title, artist, album } = match?.copy ?? shown;
    // A copy without a cover shows the one of the row.
    const coverArt = match?.copy?.image ?? track.image;
    const ids =
        match?.source === "tidal"
            ? { tidalTrackId: match.tidalTrackId }
            : match && {
                  youtubeVideoId: match.youtubeVideoId,
                  thumbnailUrl: match.copy?.image ?? undefined,
              };
    return {
        // The player likes and saves a song by the id of its service.
        id: ids
            ? resolvePreferenceTrackId({ id: key, title, artist, ...ids })
            : key,
        title,
        artist: { name: artist },
        album: { title: album ?? "", ...(coverArt && { coverArt }) },
        duration: match?.duration ?? track.durationSec ?? 0,
        ...(match && { streamSource: match.source, ...ids }),
    };
}
