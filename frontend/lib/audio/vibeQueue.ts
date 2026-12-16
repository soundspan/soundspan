import type { api } from "@/lib/api";
import { isEpisodeQueueItem } from "@/lib/queue-item";
import type { Track, useAudioState } from "@/lib/audio-state-context";

type VibeResponse = Awaited<ReturnType<typeof api.getVibeSimilarTracks>>;

function toVibeTrack(track: VibeResponse["tracks"][number]): Track {
    return {
        id: track.id,
        title: track.title,
        duration: track.duration,
        artist: track.artist,
        album: {
            title: track.album.title,
            coverArt: track.album.coverUrl ?? undefined,
            id: track.album.id,
        },
        audioFeatures: track.audioFeatures,
    };
}

/** Replace upcoming tracks in similarity order without restarting the seed. */
export function applyVibeQueue(
    state: ReturnType<typeof useAudioState>,
    seed: Track,
    { tracks, sourceFeatures }: VibeResponse,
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
