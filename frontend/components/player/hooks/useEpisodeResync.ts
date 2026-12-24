import { useCallback, useEffect, useRef } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { Podcast } from "@/lib/audio-state-context";
import { resolvePausedEpisodeResync } from "@/lib/audio/episode-resume";
import type { ProgressSave } from "@/lib/audio/progressWriter";
import { readEpisodeProgress } from "@/lib/audio/queuedEpisode";

interface UseEpisodeResyncOptions {
    /** Loaded episode, or null while other media is active. */
    episode: Podcast | null;
    isPlaying: boolean;
    saveProgress: (save: ProgressSave) => Promise<boolean>;
    noteRemoteProgress: (item: Pick<ProgressSave, "kind" | "id">) => void;
    seek: (time: number) => void;
}

/**
 * When the page becomes visible with a paused episode, move the player to a
 * position that another device saved. Otherwise resuming here would overwrite it.
 * Returns `saveProgress`, extended to remember the last position the server accepted.
 */
export function useEpisodeResync({
    episode,
    isPlaying,
    saveProgress,
    noteRemoteProgress,
    seek,
}: UseEpisodeResyncOptions): (save: ProgressSave) => Promise<boolean> {
    const episodeId = episode?.id ?? null;
    const live = useLatestRef({ episode, isPlaying, noteRemoteProgress, seek });
    const synced = useRef<{ id: string; position: number } | null>(null);
    const movingRef = useRef(false);

    // Newly loaded media starts from its own loaded position.
    useEffect(() => {
        synced.current = null;
    }, [episodeId]);

    useEffect(() => {
        if (!episodeId || isPlaying || typeof document === "undefined") return;
        const [podcastId, episodePart] = episodeId.split(":");
        let lookup = 0;
        const resync = async () => {
            if (document.visibilityState !== "visible") return;
            const attempt = ++lookup;
            const known = synced.current;
            const loaded = live.current.episode?.progress;
            const progress = await readEpisodeProgress({
                podcastId,
                episodeId: episodePart,
            });
            const { episode: active, isPlaying: playing } = live.current;
            // A save or a seek during the lookup is newer than its answer.
            if (
                attempt !== lookup ||
                synced.current !== known ||
                active?.progress !== loaded
            )
                return;
            const syncedPosition = known?.position ?? loaded?.currentTime ?? 0;
            // The writer skips repeats of its last save, which is gone from the server.
            if (
                progress &&
                (progress.isFinished || progress.currentTime !== syncedPosition)
            )
                live.current.noteRemoteProgress({
                    kind: "podcast",
                    id: episodeId,
                });
            const target = resolvePausedEpisodeResync({
                itemId: episodeId,
                activeMediaId: active?.id ?? null,
                isPlaying: playing,
                progress,
                duration: active?.duration ?? 0,
                syncedPosition,
            });
            if (target === null) return;
            synced.current = { id: episodeId, position: target };
            movingRef.current = true;
            try {
                live.current.seek(target);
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
            // The seek event saves synchronously. The server already has this position.
            if (movingRef.current) return true;
            const saved = await saveProgress(save);
            if (saved && save.id === live.current.episode?.id)
                synced.current = { id: save.id, position: save.currentTime };
            return saved;
        },
        [saveProgress, live],
    );
}
