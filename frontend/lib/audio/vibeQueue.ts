import type { SimilarTracksResponse, VibeMatch } from "@/lib/api";
import { isEpisodeQueueItem } from "@/lib/queue-item";
import type { Track, useAudioState } from "@/lib/audio-state-context";

function toVibeTrack(track: VibeMatch): Track {
    return {
        id: track.id,
        title: track.title,
        duration: track.duration,
        loudnessLufs: track.loudnessLufs,
        truePeakDb: track.truePeakDb,
        artist: track.artist,
        album: {
            title: track.album.title,
            coverArt: track.album.coverUrl ?? undefined,
            id: track.album.id,
            albumLoudnessLufs: track.album.albumLoudnessLufs,
            albumTruePeakDb: track.album.albumTruePeakDb,
        },
        audioFeatures: track.audioFeatures,
    };
}

/** Replace upcoming tracks in similarity order without restarting the seed. */
export function applyVibeQueue(
    state: ReturnType<typeof useAudioState>,
    seed: Track,
    { tracks, sourceFeatures }: SimilarTracksResponse,
) {
    const matches = tracks.map(toVibeTrack);
    state.setIsShuffle(false);
    state.setShuffleIndices([]);
    state.setVibeMode(true);
    state.setVibeSourceFeatures(sourceFeatures ?? seed.audioFeatures ?? null);
    state.setVibeQueueIds([seed.id, ...matches.map((track) => track.id)]);
    state.setQueue((previous) => {
        // The playing entry can carry measurements absent from the track summary.
        const item = previous[state.currentIndex];
        const base =
            item?.id === seed.id && !isEpisodeQueueItem(item) ? item : seed;
        const first = sourceFeatures
            ? {
                  ...base,
                  audioFeatures: { ...base.audioFeatures, ...sourceFeatures },
              }
            : base;
        return [first, ...matches];
    });
    state.setCurrentIndex(0);
}
