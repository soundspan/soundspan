import { useCallback, useEffect, useRef } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { Podcast } from "@/lib/audio-state-context";
import {
    resolvePausedEpisodeResync,
    type EpisodeResumeProgress,
} from "@/lib/audio/episode-resume";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { ProgressSave, ProgressWriter } from "@/lib/audio/progressWriter";
import { readEpisodeProgress } from "@/lib/audio/queuedEpisode";

interface UseEpisodeResyncOptions {
    /** Loaded episode, or null while other media is active. */
    episode: Podcast | null;
    isPlaying: boolean;
    saveProgress: (save: ProgressSave) => Promise<boolean>;
    adoptRemote: ProgressWriter["adoptRemote"];
    seek: (time: number) => void;
}

/**
 * When the page becomes visible with a paused episode, move the player to a
 * position that another device saved. Otherwise resuming here would overwrite it.
 * Returns `saveProgress`, extended to remember what the server accepted.
 */
export function useEpisodeResync({
    episode,
    isPlaying,
    saveProgress,
    adoptRemote,
    seek,
}: UseEpisodeResyncOptions): (save: ProgressSave) => Promise<boolean> {
    const episodeId = episode?.id ?? null;
    const progress = episode?.progress;
    const live = useLatestRef({ episode, isPlaying, adoptRemote, seek });
    const known = useRef<EpisodeResumeProgress>({ currentTime: 0 });
    const seekedRef = useRef<number | null>(null);
    const movingRef = useRef(false);

    useEffect(() => {
        seekedRef.current = null;
    }, [episodeId]);

    // A seek changes the episode's progress before the server accepts it. Any
    // other change is server progress: a loaded selection or a later refresh.
    useEffect(() => {
        if (progress && progress.currentTime === seekedRef.current) return;
        known.current = progress ?? { currentTime: 0 };
    }, [episodeId, progress]);

    useEffect(() => {
        if (!episodeId || isPlaying || typeof document === "undefined") return;
        const [podcastId, episodePart] = episodeId.split(":");
        let lookup = 0;
        const resync = async () => {
            if (document.visibilityState !== "visible") return;
            const attempt = ++lookup;
            const before = known.current;
            const loaded = live.current.episode?.progress;
            const remote = await readEpisodeProgress({
                podcastId,
                episodeId: episodePart,
            });
            const { episode: active, isPlaying: playing } = live.current;
            // A save or a seek during the lookup is newer than its answer.
            if (
                attempt !== lookup ||
                known.current !== before ||
                active?.progress !== loaded
            )
                return;
            const change = resolvePausedEpisodeResync({
                itemId: episodeId,
                activeMediaId: active?.id ?? null,
                isPlaying: playing,
                progress: remote,
                duration: active?.duration ?? 0,
                known: before,
            });
            if (!remote || !change) return;
            const adopted = live.current.adoptRemote(
                {
                    ...remote,
                    kind: "podcast",
                    id: episodeId,
                    // Match the duration that this player's own saves carry.
                    duration:
                        audioEngine.getDuration() || active?.duration || 0,
                },
                audioEngine.getCurrentTime() || before.currentTime,
            );
            if (!adopted) return;
            known.current = remote;
            if (change.startAt === undefined) return;
            movingRef.current = true;
            try {
                live.current.seek(change.startAt);
            } finally {
                movingRef.current = false;
            }
        };
        const onVisible = () => void resync();
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            // Playback started or the media changed. Drop any pending answer.
            lookup = -1;
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [episodeId, isPlaying, live]);

    return useCallback(
        async (save: ProgressSave) => {
            if (save.intent === "seek") seekedRef.current = save.currentTime;
            // The seek event saves synchronously. The server already has this position.
            if (movingRef.current) return true;
            const saved = await saveProgress(save);
            if (saved && save.id === live.current.episode?.id)
                known.current = save;
            return saved;
        },
        [saveProgress, live],
    );
}
