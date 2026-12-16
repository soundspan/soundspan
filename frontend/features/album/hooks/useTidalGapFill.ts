import { useAlbumMatches } from "@/hooks/useProviderMatches";
import type { Album, AlbumSource } from "../types";

/** Fill discovery tracks and library gaps, leaving local files untouched. */
export function useTidalGapFill(
    album: Album | null | undefined,
    source?: AlbumSource,
) {
    const {
        enriched,
        available: tidalAvailable,
        ...state
    } = useAlbumMatches("tidal", album, source);
    return { ...state, tidalAvailable, enrichedTracks: enriched };
}
