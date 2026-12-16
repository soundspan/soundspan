import { useTopTrackMatches } from "@/hooks/useProviderMatches";
import type { Artist, Track } from "../types";

/** Keep preferred tracks and fill gaps even when only the artist MBID is known. */
export function useYtMusicTopTracks(
    artist: Artist | null | undefined,
    preferred?: Track[],
) {
    const {
        enriched,
        available: ytMusicAvailable,
        ...state
    } = useTopTrackMatches("youtube", artist, preferred);
    return { ...state, ytMusicAvailable, enrichedTopTracks: enriched };
}
