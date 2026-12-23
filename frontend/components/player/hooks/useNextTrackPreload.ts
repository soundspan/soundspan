import { useEffect, type MutableRefObject } from "react";
import type { Podcast, Track } from "@/lib/audio-state-context";
import { isEpisodeQueueItem, type QueueItem } from "@/lib/queue-item";
import { api } from "@/lib/api";
import {
    resolveQueueAdvance,
    type ResolveQueueAdvanceInput,
} from "@/lib/audio/queue-advance-policy";
import { selectTrackStream } from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import {
    resolveNextTrackPreloadDecision,
    type NextTrackPreloadInput,
} from "@/lib/audio-engine/nextTrackPreloadPolicy";
import { resolveTrackFormatHint } from "../audioPlaybackOrchestratorPolicy";
import { isServerUnreachable } from "@/lib/deviceLibrary/connection";
import { deviceFileUrls, waitForFirstIndex } from "@/lib/deviceLibrary/runtime";
import { preloadPlaybackSource } from "./deviceSource";

interface QueueSelection extends Omit<ResolveQueueAdvanceInput, "action"> {
    queue: readonly QueueItem[];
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
    const next = resolveQueueAdvance({ ...selection, action: "next" });
    if (next.kind === "stop") return null;
    const track = selection.queue[next.index];
    if (!track || isEpisodeQueueItem(track) || track.id === previousId)
        return null;
    if (
        isServerUnreachable() &&
        deviceFileUrls.lookup(track.id).status === "none"
    )
        return null;
    const { url } = selectTrackStream(track, selection.youtubeLinked, api);
    preloadPlaybackSource(
        { url, format: resolveTrackFormatHint(track) },
        track.id,
    );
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
    // Music can preload during a track or podcast episode. Audiobooks have no queue.
    useEffect(() => {
        const hasActiveQueueMedia =
            playbackType === "track"
                ? Boolean(currentTrack)
                : playbackType === "podcast"
                  ? Boolean(currentPodcast)
                  : false;
        if (!hasActiveQueueMedia || !isPlaying) {
            return;
        }

        const preload = () => {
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
        };
        // A stream chosen before the saved files are known hides their copy.
        const opening = waitForFirstIndex();
        if (!opening) {
            preload();
            return;
        }
        // Every change of the selection runs this effect again.
        let isCurrent = true;
        void opening.then(() => {
            if (isCurrent) preload();
        });
        return () => {
            isCurrent = false;
        };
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
