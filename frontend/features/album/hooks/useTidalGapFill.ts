import { useTidalMatches } from "@/hooks/useTidalMatches";
import type { Album, AlbumSource, Track } from "../types";

const discoveryTrack = () => true;
const missingFile = (track: Track) => !track.filePath;

/** Fill discovery tracks and library gaps, leaving local files untouched. */
export function useTidalGapFill(
    album: Album | null | undefined,
    source?: AlbumSource,
) {
    const { enriched, ...state } = useTidalMatches({
        kind: "album",
        id: album?.id,
        artist: album?.artist?.name || "",
        albumTitle: album?.title,
        tracks: album?.tracks,
        eligible: source === "discovery" ? discoveryTrack : missingFile,
    });
    return { ...state, enrichedTracks: enriched };
}
