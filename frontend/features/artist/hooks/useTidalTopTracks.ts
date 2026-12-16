import { useTopTrackMatches } from "@/hooks/useProviderMatches";
import type { Artist } from "../types";

/** Fill unowned top tracks, including discovery artists identified only by MBID. */
export function useTidalTopTracks(artist: Artist | null | undefined) {
    const {
        enriched,
        available: tidalAvailable,
        ...state
    } = useTopTrackMatches("tidal", artist);
    return { ...state, tidalAvailable, enrichedTopTracks: enriched };
}
