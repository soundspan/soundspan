import { useCallback, useEffect, type MutableRefObject } from "react";
import type { Audiobook, Podcast } from "@/lib/audio-state-context";
import type { ProgressSave } from "@/lib/audio/progressWriter";
import { audioSeekEmitter } from "@/lib/audio-seek-emitter";
import {
    useEpisodeContinuation,
    type UseEpisodeContinuationOptions,
} from "./useEpisodeContinuation";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";

interface UseProgressSaveCallbacksOptions {
    currentAudiobook: Audiobook | null;
    currentPodcast: Podcast | null;
    isBuffering: boolean;
    saveProgress: (save: ProgressSave) => Promise<boolean>;
}

function useMediaSave(
    kind: ProgressSave["kind"],
    item: Audiobook | Podcast | null,
    buffering: boolean,
    save: UseProgressSaveCallbacksOptions["saveProgress"],
) {
    const id = item?.id;
    const fallback = item?.duration;
    useEffect(() => {
        if (!id) return;
        return audioSeekEmitter.subscribe((currentTime) => {
            const duration = audioEngine.getDuration() || fallback || 0;
            void save({
                kind,
                id,
                currentTime,
                duration,
                isFinished: false,
                intent: "seek",
            });
        });
    }, [kind, id, fallback, save]);
    return useCallback(
        (isFinished = false) => {
            if (!id || (buffering && !isFinished)) return;
            const duration = audioEngine.getDuration() || fallback || 0;
            const currentTime =
                isFinished && duration > 0
                    ? duration
                    : audioEngine.getCurrentTime();
            if (!isFinished && currentTime <= 0) return;
            void save({ kind, id, currentTime, duration, isFinished });
        },
        [kind, id, fallback, buffering, save],
    );
}

/** Capture the item and engine clock at the point of pause or completion. */
export function useProgressSaveCallbacks({
    currentAudiobook,
    currentPodcast,
    isBuffering,
    saveProgress,
}: UseProgressSaveCallbacksOptions) {
    return {
        saveAudiobookProgress: useMediaSave(
            "audiobook",
            currentAudiobook,
            false,
            saveProgress,
        ),
        savePodcastProgress: useMediaSave(
            "podcast",
            currentPodcast,
            isBuffering,
            saveProgress,
        ),
    };
}

interface UseProgressPersistenceOptions extends UseEpisodeContinuationOptions {
    playbackType: "track" | "audiobook" | "podcast" | null;
    saveAudiobookProgress: (isFinished?: boolean) => void;
    savePodcastProgress: (isFinished?: boolean) => void;
    progressSaveIntervalRef: MutableRefObject<NodeJS.Timeout | null>;
}

/** Runs the existing periodic progress persistence effect. */
export function useProgressPersistence({
    playbackType,
    isPlaying,
    saveAudiobookProgress,
    savePodcastProgress,
    progressSaveIntervalRef,
    ...continuation
}: UseProgressPersistenceOptions): void {
    useEpisodeContinuation({ isPlaying, ...continuation });
    // Periodic progress saving for audiobooks and podcasts
    useEffect(() => {
        if (playbackType !== "audiobook" && playbackType !== "podcast") {
            if (progressSaveIntervalRef.current) {
                clearInterval(progressSaveIntervalRef.current);
                progressSaveIntervalRef.current = null;
            }
            return;
        }

        if (!isPlaying) {
            if (playbackType === "audiobook") {
                saveAudiobookProgress();
            } else if (playbackType === "podcast") {
                savePodcastProgress();
            }
        }

        if (isPlaying) {
            // Clear any existing interval before creating a new one
            if (progressSaveIntervalRef.current) {
                clearInterval(progressSaveIntervalRef.current);
            }
            progressSaveIntervalRef.current = setInterval(() => {
                if (playbackType === "audiobook") {
                    saveAudiobookProgress();
                } else if (playbackType === "podcast") {
                    savePodcastProgress();
                }
            }, 30000);
        }

        return () => {
            if (progressSaveIntervalRef.current) {
                clearInterval(progressSaveIntervalRef.current);
                progressSaveIntervalRef.current = null;
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [playbackType, isPlaying, saveAudiobookProgress, savePodcastProgress]);
}
