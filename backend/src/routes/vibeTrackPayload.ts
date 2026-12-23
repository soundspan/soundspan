import type { NearestTrackRow } from "../services/trackEmbeddings";

/** Map a nearest-neighbour row to the track shape every vibe route returns. */
export function formatNearestTrack(row: NearestTrackRow) {
    return {
        id: row.id,
        title: row.title,
        distance: row.distance,
        similarity: Math.max(0, 1 - row.distance / 2),
        loudnessLufs: row.loudnessLufs ?? null,
        truePeakDb: row.truePeakDb ?? null,
        album: {
            id: row.albumId,
            title: row.albumTitle,
            coverUrl: row.albumCoverUrl,
            albumLoudnessLufs: row.albumLoudnessLufs ?? null,
            albumTruePeakDb: row.albumTruePeakDb ?? null,
        },
        artist: { id: row.artistId, name: row.artistName },
        // Mirrors GET /api/vibe/similar/:trackId's audioFeatures shape so the
        // map/journey/path UI can render the same energy/valence/danceability/
        // arousal readout for every track surface, not just similar-tracks.
        audioFeatures: {
            energy: row.energy,
            valence: row.valence,
            danceability: row.danceability,
            arousal: row.arousal,
        },
    };
}
