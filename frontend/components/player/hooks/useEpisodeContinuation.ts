import { useEffect, useRef, type RefObject } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { EpisodeSaves } from "@/hooks/useProgressWriter";
import { EpisodeListening } from "@/lib/audio/episodeListening";
import { resolveEpisodeContinuation } from "@/lib/audio/episode-resume";
import { loadQueuedEpisode } from "@/lib/audio/queuedEpisode";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import { audioSeekEmitter } from "@/lib/audio-seek-emitter";
import type { Podcast } from "@/lib/audio-state-context";

/** A move normally lands within a second. A failed seek must not block saves for good. */
const MOVE_LIMIT_MS = 30_000;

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
    const listening = useRef(new EpisodeListening());

    // The audio load captures this start. A later refresh changes only the episode.
    useEffect(() => {
        loadedFrom.current = live.current.episode?.progress?.currentTime ?? 0;
    }, [episodeId, live]);

    useEffect(() => {
        if (!episodeId) return;
        const report = ({ timeSec }: { timeSec: number }) => {
            if (!audioEngine.isPlaying() || isLoadingRef.current) return;
            if (listening.current.report(timeSec, Date.now()))
                episodeSaves.noteListened({ id: episodeId, position: timeSec });
        };
        const jump = () => listening.current.jump();
        audioEngine.on("timeupdate", report);
        audioEngine.on("seek", jump);
        return () => {
            audioEngine.off("timeupdate", report);
            audioEngine.off("seek", jump);
        };
    }, [episodeId, isLoadingRef, episodeSaves]);

    useEffect(() => {
        if (!episodeId || !isPlaying) return;
        const known = episodeSaves.acknowledged(episodeId);
        listening.current.start(known !== null);
        // This tab has a newer position than the server.
        if (known === null) return;
        episodeSaves.noteListened(null);
        const readPosition = (loading: number) =>
            isLoadingRef.current ? loading : audioEngine.getCurrentTime();
        const startedAt = readPosition(loadedFrom.current);
        const [podcastId, episodePart] = episodeId.split(":");
        const lookup = loadQueuedEpisode(
            { podcastId, episodeId: episodePart },
            (progress) => {
                listening.current.settle();
                if (episodeSaves.acknowledged(episodeId) !== known) return;
                const target = resolveEpisodeContinuation({
                    progress,
                    startedAt,
                    position: readPosition(startedAt),
                });
                if (target === null) return;
                live.current.seek(target);
                // The engine moves later, after the seek has checked the cache.
                listening.current.waitFor(target, Date.now() + MOVE_LIMIT_MS);
            },
        );
        const unsubscribe = audioSeekEmitter.subscribe(() => {
            lookup.cancel();
            listening.current.settle();
        });
        return () => {
            unsubscribe();
            lookup.cancel();
        };
    }, [episodeId, isPlaying, isLoadingRef, episodeSaves, live]);
}
