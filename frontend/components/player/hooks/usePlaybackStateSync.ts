import { useEffect } from "react";
import type { Track } from "@/lib/audio-state-context";
import type { PlaybackStreamProfile } from "@/lib/audio-playback-context";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";
import type { usePlaybackRecoveryHelpers } from "./usePlaybackRecoveryHelpers";
import { usePlayRecording } from "./usePlayRecording";

interface UsePlaybackStateSyncOptions {
    refs: PlaybackOrchestratorRefs;
    playbackRecoveryHelpers: ReturnType<typeof usePlaybackRecoveryHelpers>;
    currentTrack: Track | null;
    playbackType: "track" | "audiobook" | "podcast" | null;
    queue: readonly unknown[];
    currentIndex: number;
    setStreamProfile: (profile: PlaybackStreamProfile | null) => void;
}

/** Keeps orchestrator refs synchronized with React playback state. */
export function usePlaybackStateSync({
    refs,
    playbackRecoveryHelpers,
    currentTrack,
    playbackType,
    queue,
    currentIndex,
    setStreamProfile,
}: UsePlaybackStateSyncOptions): void {
    const { clearTransientTrackRecovery } = playbackRecoveryHelpers;
    const {
        currentTrackRef,
        trackEndWatchdogRef,
        startupRecoveryAttemptedTrackIdRef,
        transientTrackRecoveryTrackIdRef,
        queueLengthRef,
        playbackTypeRef,
    } = refs;

    useEffect(() => {
        const previousTrackId = currentTrackRef.current?.id ?? null;
        currentTrackRef.current = currentTrack;
        const currentTrackId = currentTrack?.id ?? null;
        if (previousTrackId !== currentTrackId) {
            trackEndWatchdogRef.current?.clear();
        }
        if (currentTrack?.id !== startupRecoveryAttemptedTrackIdRef.current) {
            startupRecoveryAttemptedTrackIdRef.current = null;
        }
        if (currentTrack?.id !== transientTrackRecoveryTrackIdRef.current) {
            clearTransientTrackRecovery(true);
        }
        // Only the load effect knows which route the engine selected.
        if (!currentTrack) {
            setStreamProfile(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [currentTrack, clearTransientTrackRecovery, setStreamProfile]);

    usePlayRecording({ refs, playbackType, currentTrack, queue, currentIndex });

    useEffect(() => {
        queueLengthRef.current = queue.length;
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [queue.length]);

    useEffect(() => {
        playbackTypeRef.current = playbackType;
        if (playbackType !== "track") {
            trackEndWatchdogRef.current?.clear();
            setStreamProfile(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [playbackType, setStreamProfile]);
}
