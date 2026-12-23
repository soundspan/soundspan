import { useCallback } from "react";
import type { buildPlaybackView } from "@/lib/audio-playback-view";
import { useAudioState } from "@/lib/audio-state-context";
import { setPendingTrackStart } from "@/lib/audio/pendingTrackStart";
import type { QueueRestore } from "@/lib/audio/continuePlan";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import { saveTrackPosition } from "@/lib/persisted-playback-position";
import { usePlaybackStorage } from "@/lib/playbackStorage";

interface RestoreControls {
    beginAdvance: () => boolean;
    selectMedia: (id: string | null) => void;
    persistEpisodeProgressBeforeSwitch: (nextMediaId: string | null) => void;
    getPlaybackView: () => ReturnType<typeof buildPlaybackView>;
    seek: (time: number) => void;
}

type Player = ReturnType<typeof useAudioState>;

function selectQueue(player: Player, restore: QueueRestore) {
    if (player.vibeMode) {
        player.setVibeMode(false);
        player.setVibeSourceFeatures(null);
        player.setVibeQueueIds([]);
    }
    player.setPlaybackType("track");
    player.setCurrentAudiobook(null);
    player.setCurrentPodcast(null);
    player.setQueue(restore.queue);
    player.selectQueueIndex(restore.currentIndex);
    player.setCurrentTrack(restore.queue[restore.currentIndex]);
    player.setIsShuffle(restore.isShuffle);
    player.setShuffleIndices(restore.shuffleOrder);
    player.setRepeatOneCount(0);
}

/** Replace the personal queue and start it at a saved position. Volume, output and repeat stay local. */
export function useRestoreQueue({
    beginAdvance,
    selectMedia,
    persistEpisodeProgressBeforeSwitch,
    getPlaybackView,
    seek,
}: RestoreControls) {
    const player = useAudioState();
    const { keys } = usePlaybackStorage();
    return useCallback(
        (restore: QueueRestore): boolean => {
            const { queue, currentIndex, position } = restore;
            const track = queue[currentIndex];
            if (!track || isListenTogetherActiveOrPending() || !beginAdvance())
                return false;
            persistEpisodeProgressBeforeSwitch(track.id);
            selectMedia(track.id);
            // selectQueue starts the next occurrence.
            setPendingTrackStart(
                {
                    trackId: track.id,
                    playOccurrence: player.playOccurrence + 1,
                },
                position,
            );
            saveTrackPosition(keys, track.id, position);
            selectQueue(player, restore);
            const playback = getPlaybackView();
            // The engine keeps a source that is already loaded, so move it instead.
            if (
                player.playbackType === "track" &&
                player.currentTrack?.id === track.id
            )
                seek(position);
            else playback.setCurrentTime(position);
            playback.setIsPlaying(true);
            return true;
        },
        [
            player,
            keys,
            beginAdvance,
            selectMedia,
            persistEpisodeProgressBeforeSwitch,
            getPlaybackView,
            seek,
        ],
    );
}
