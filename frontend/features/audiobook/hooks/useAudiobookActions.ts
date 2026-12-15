"use client";

import { useCallback } from "react";
import {
    useAudioControls,
    useAudioState,
    usePlaybackStatus,
} from "@/lib/audio-context";
import { usePlaybackProgress } from "@/lib/audio-playback-context";
import { useToast } from "@/lib/toast-context";
import type { Audiobook } from "../types";

/**
 * Executes useAudiobookActions.
 */
export function useAudiobookActions(
    audiobookId: string,
    audiobook: Audiobook | null,
    refetch: () => void,
) {
    const { currentAudiobook, playbackType } = useAudioState();
    const { isPlaying } = usePlaybackStatus();
    // Consumers display the live position, so this hook is a clock consumer.
    const { currentTime } = usePlaybackProgress();
    const { pause, resume, playAudiobook, seek, saveProgress } =
        useAudioControls();
    const { toast } = useToast();

    const isThisBookPlaying =
        currentAudiobook?.id === audiobookId && playbackType === "audiobook";

    const handlePlayPause = useCallback(() => {
        if (!audiobook) return;

        // If no audiobook playing, or a DIFFERENT audiobook is playing, start this one
        if (!currentAudiobook || currentAudiobook.id !== audiobookId) {
            playAudiobook(audiobook);
        } else if (isPlaying) {
            // Same audiobook is playing - pause it
            pause();
        } else {
            // Same audiobook is paused - resume it
            resume();
        }
    }, [
        audiobook,
        audiobookId,
        currentAudiobook,
        isPlaying,
        pause,
        resume,
        playAudiobook,
    ]);

    const changeProgress = useCallback(
        async (intent: "complete" | "reset") => {
            const complete = intent === "complete";
            if (complete && !audiobook) return;
            if (isThisBookPlaying && isPlaying) pause();
            const duration =
                audiobook?.duration ||
                (isThisBookPlaying ? currentAudiobook?.duration : 0) ||
                0;
            const saved = await saveProgress({
                kind: "audiobook",
                id: audiobookId,
                duration,
                intent,
                currentTime: complete ? duration : 0,
                isFinished: complete,
            });
            if (!saved) {
                toast.error(
                    complete
                        ? "Failed to mark as completed"
                        : "Failed to reset progress",
                );
                return;
            }
            toast.success(complete ? "Marked as completed" : "Progress reset");
            refetch();
        },
        [
            audiobook,
            audiobookId,
            isThisBookPlaying,
            isPlaying,
            pause,
            currentAudiobook?.duration,
            saveProgress,
            toast,
            refetch,
        ],
    );

    const handleMarkAsCompleted = useCallback(
        () => changeProgress("complete"),
        [changeProgress],
    );
    const handleResetProgress = useCallback(
        () => changeProgress("reset"),
        [changeProgress],
    );

    const seekToChapter = useCallback(
        (startTime: number) => {
            if (!audiobook || !Number.isFinite(startTime) || startTime < 0)
                return;
            if (isThisBookPlaying) return seek(startTime);
            // The engine still belongs to the outgoing book until React commits.
            const duration = audiobook.duration;
            const currentTime =
                duration > 0 ? Math.min(startTime, duration) : startTime;
            const started = playAudiobook({
                ...audiobook,
                progress: {
                    currentTime,
                    progress: duration > 0 ? (currentTime / duration) * 100 : 0,
                    isFinished: false,
                    lastPlayedAt: new Date(),
                },
            });
            if (!started) return;
            void saveProgress({
                kind: "audiobook",
                id: audiobook.id,
                currentTime,
                duration,
                isFinished: false,
                intent: "seek",
            });
        },
        [audiobook, isThisBookPlaying, playAudiobook, seek, saveProgress],
    );

    return {
        isThisBookPlaying,
        isPlaying,
        currentTime,
        handlePlayPause,
        handleMarkAsCompleted,
        handleResetProgress,
        seekToChapter,
    };
}
