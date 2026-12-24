import { useEffect, useRef, type RefObject } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { EpisodeSaves } from "@/hooks/useProgressWriter";
import { resolveEpisodeContinuation } from "@/lib/audio/episode-resume";
import { loadQueuedEpisode } from "@/lib/audio/queuedEpisode";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import { audioSeekEmitter } from "@/lib/audio-seek-emitter";
import type { Podcast } from "@/lib/audio-state-context";

/** What the player tells {@link useEpisodeContinuation}. */
export interface UseEpisodeContinuationOptions {
    /** Loaded episode, or null while other media is active. */
    episode: Podcast | null;
    isPlaying: boolean;
    isLoadingRef: RefObject<boolean>;
    episodeSaves: EpisodeSaves;
    seek: (time: number) => void;
}

/**
 * Keep this player from overwriting a position from another device. Report real
 * playback, which automatic saves need. When playback starts, look up the saved
 * progress in parallel and continue there if another device moved on.
 */
export function useEpisodeContinuation({
    episode,
    isPlaying,
    isLoadingRef,
    episodeSaves,
    seek,
}: UseEpisodeContinuationOptions): void {
    const episodeId = episode?.id ?? null;
    const live = useLatestRef({ episode, seek });
    const loadedFrom = useRef(0);

    // The audio load captures this start. A later refresh changes only the episode.
    useEffect(() => {
        loadedFrom.current = live.current.episode?.progress?.currentTime ?? 0;
    }, [episodeId, live]);

    useEffect(() => {
        if (!episodeId) return;
        const notePlayed = () => {
            if (audioEngine.isPlaying() && !isLoadingRef.current)
                episodeSaves.notePlayed(episodeId);
        };
        audioEngine.on("timeupdate", notePlayed);
        return () => audioEngine.off("timeupdate", notePlayed);
    }, [episodeId, isLoadingRef, episodeSaves]);

    useEffect(() => {
        if (!episodeId || !isPlaying) return;
        const known = episodeSaves.acknowledged(episodeId);
        // This tab has a newer position than the server.
        if (known === null) return;
        const readPosition = (loading: number) =>
            isLoadingRef.current ? loading : audioEngine.getCurrentTime();
        const startedAt = readPosition(loadedFrom.current);
        const [podcastId, episodePart] = episodeId.split(":");
        const lookup = loadQueuedEpisode(
            { podcastId, episodeId: episodePart },
            (progress) => {
                if (episodeSaves.acknowledged(episodeId) !== known) return;
                const target = resolveEpisodeContinuation({
                    progress,
                    startedAt,
                    position: readPosition(startedAt),
                });
                if (target !== null) live.current.seek(target);
            },
        );
        const unsubscribe = audioSeekEmitter.subscribe(lookup.cancel);
        return () => {
            unsubscribe();
            lookup.cancel();
        };
    }, [episodeId, isPlaying, isLoadingRef, episodeSaves, live]);
}
