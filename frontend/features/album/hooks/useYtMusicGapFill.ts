import { useAlbumMatches } from "@/hooks/useProviderMatches";
import type { Album, AlbumSource } from "../types";
import type { useTidalGapFill } from "./useTidalGapFill";

/** Keep local files and TIDAL hits while filling remaining album positions. */
export function useYtMusicGapFill(
    album: Album | null | undefined,
    source: AlbumSource | null,
    preferred?: ReturnType<typeof useTidalGapFill>,
) {
    const {
        enriched,
        available: ytMusicAvailable,
        ...state
    } = useAlbumMatches("youtube", album, source, preferred);
    return { ...state, ytMusicAvailable, enrichedTracks: enriched };
}
