import { useEffect, type MutableRefObject } from "react";
import type { Podcast, Track } from "@/lib/audio-state-context";
import type { QueueItem } from "@/lib/queue-item";
import { api } from "@/lib/api";
import {
    getNextTrackInfo,
    selectTrackStream,
} from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import {
    resolveNextTrackPreloadDecision,
    type NextTrackPreloadInput,
} from "@/lib/audio-engine/nextTrackPreloadPolicy";
import { resolveTrackFormatHint } from "../audioPlaybackOrchestratorPolicy";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";

interface QueueSelection {
    queue: QueueItem[];
    currentIndex: number;
    isShuffle: boolean;
    shuffleIndices: number[];
    repeatMode: "off" | "one" | "all";
}

interface UseNextTrackPreloadOptions extends QueueSelection {
    playbackType: "track" | "audiobook" | "podcast" | null;
    currentTrack: Track | null;
    currentPodcast: Podcast | null;
    isPlaying: boolean;
    lastPreloadedTrackIdRef: MutableRefObject<string | null>;
    ytMusicAuthenticatedRef: MutableRefObject<boolean>;
}

type PreloadSelection = QueueSelection & { youtubeLinked: boolean };

function preloadNextTrack(
    selection: PreloadSelection,
    previousId?: string | null,
): string | null {
    const {
        queue,
        currentIndex,
        isShuffle,
        shuffleIndices,
        repeatMode,
        youtubeLinked,
    } = selection;
    const track = getNextTrackInfo(
        queue,
        currentIndex,
        isShuffle,
        shuffleIndices,
        repeatMode,
    );
    if (!track || track.id === previousId) return null;
    const { url } = selectTrackStream(track, youtubeLinked, api);
    audioEngine.preload(url, resolveTrackFormatHint(track));
    return track.id;
}

/** Retains the iOS audio session by preloading before React advances the queue. */
export function preloadAtTrackEnd(
    selection: PreloadSelection & NextTrackPreloadInput,
): void {
    if (resolveNextTrackPreloadDecision(selection).shouldPreload) {
        preloadNextTrack(selection);
    }
}

/** Preloads the next music queue item without changing playback state. */
export function useNextTrackPreload({
    playbackType,
    currentTrack,
    currentPodcast,
    isPlaying,
    queue,
    currentIndex,
    isShuffle,
    shuffleIndices,
    repeatMode,
    lastPreloadedTrackIdRef,
    ytMusicAuthenticatedRef,
}: UseNextTrackPreloadOptions): void {
    // Preload next track for gapless playback (music only)
    useEffect(() => {
        // Preload while a track or podcast episode plays — but only when the
        // NEXT queue item is a music track (getNextTrackInfo returns null for
        // episode items). Audiobooks have no queue and never preload.
        const hasActiveQueueMedia =
            playbackType === "track"
                ? Boolean(currentTrack)
                : playbackType === "podcast"
                  ? Boolean(currentPodcast)
                  : false;
        if (!hasActiveQueueMedia || !isPlaying) {
            return;
        }

        const id = preloadNextTrack(
            {
                queue,
                currentIndex,
                isShuffle,
                shuffleIndices,
                repeatMode,
                youtubeLinked: ytMusicAuthenticatedRef.current,
            },
            lastPreloadedTrackIdRef.current,
        );
        if (id) lastPreloadedTrackIdRef.current = id;
    }, [
        playbackType,
        currentTrack,
        currentPodcast,
        isPlaying,
        queue,
        currentIndex,
        isShuffle,
        shuffleIndices,
        repeatMode,
        ytMusicAuthenticatedRef,
        lastPreloadedTrackIdRef,
    ]);
}
