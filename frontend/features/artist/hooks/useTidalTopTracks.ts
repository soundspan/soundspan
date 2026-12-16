import { useTidalMatches } from "@/hooks/useTidalMatches";
import type { Artist, Track } from "../types";

function missingAlbum(track: Track) {
    return (
        !track.album?.id ||
        !track.album.title ||
        track.album.title === "Unknown Album"
    );
}

/** Fill unowned top tracks, including discovery artists identified only by MBID. */
export function useTidalTopTracks(artist: Artist | null | undefined) {
    const { enriched, ...state } = useTidalMatches({
        kind: "artist",
        id: artist?.id || artist?.mbid,
        artist: artist?.name || "",
        tracks: artist?.topTracks,
        eligible: missingAlbum,
    });
    return { ...state, enrichedTopTracks: enriched };
}
