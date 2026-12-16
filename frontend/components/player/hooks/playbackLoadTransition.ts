import { playbackStateMachine } from "@/lib/audio";
import { shouldPreemptInFlightAudioLoad } from "@/lib/audio-load-preemption";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import { consumePlaybackAdvanceOrigin } from "@/lib/audio-engine/playbackAdvanceOrigin";
import type { PlaybackStreamProfile } from "@/lib/audio-playback-context";
import { isAdvancePlayIntentFresh } from "../audioPlaybackOrchestratorPolicy";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";

/** Loader resources released on unmount, replacement or an empty queue. */
export interface PlaybackLoadCleanup {
    refs: PlaybackOrchestratorRefs;
    clearPendingTrackErrorSkip: () => void;
    clearStartupPlaybackRecovery: () => void;
    clearTransientTrackRecovery: (resetAttempts?: boolean) => void;
}

interface LoadTransition extends PlaybackLoadCleanup {
    currentMediaId: string | null;
    trackId: string | null;
    isPlaying: boolean;
    applyCurrentOutputState: () => void;
    markStartupStabilityWindow: (
        trackId: string | null,
        reason: string,
    ) => void;
    setStreamProfile: (profile: PlaybackStreamProfile | null) => void;
}

/** Releases the listeners and timeout or retry delay of a single attempt. */
export function clearLoadAttempt(refs: PlaybackOrchestratorRefs): void {
    const { loadTimeoutRef, loadListenerRef, loadErrorListenerRef } = refs;
    if (loadTimeoutRef.current) {
        clearTimeout(loadTimeoutRef.current);
        loadTimeoutRef.current = null;
    }
    if (loadListenerRef.current) {
        audioEngine.off("load", loadListenerRef.current);
        loadListenerRef.current = null;
    }
    if (loadErrorListenerRef.current) {
        audioEngine.off("loaderror", loadErrorListenerRef.current);
        loadErrorListenerRef.current = null;
    }
}

/** Retires a pending selection before stopping, replacing or unmounting its source. */
export function retirePlaybackLoad(options: PlaybackLoadCleanup): void {
    const { refs } = options;
    refs.isLoadingRef.current = false;
    refs.recoverablePlayErrorPendingRef.current = false;
    refs.desiredLoadPlayRef.current = null;
    refs.cancelledLoadPlayIdRef.current = null;
    refs.activeEngineTrackIdRef.current = null;
    refs.lastTrackIdRef.current = null;
    refs.loadTimeoutRetryCountRef.current = 0;
    clearLoadAttempt(refs);
    options.clearPendingTrackErrorSkip();
    options.clearStartupPlaybackRecovery();
    options.clearTransientTrackRecovery(true);
    audioEngine.stop();
}

function clearMedia(options: LoadTransition): void {
    const { refs } = options;
    refs.trackEndWatchdogRef.current?.clear();
    refs.wasPlayingWhenHiddenRef.current = false;
    options.markStartupStabilityWindow(null, "media_cleared");
    options.setStreamProfile(null);
    retirePlaybackLoad(options);
    playbackStateMachine.forceTransition("IDLE");
    refs.heartbeatRef.current?.stop();
}

function resumeCurrentMedia({
    refs,
    isPlaying,
    applyCurrentOutputState,
}: LoadTransition): void {
    // Seeking and in-flight loads each own their deferred play action.
    if (refs.isSeekingRef.current || refs.isLoadingRef.current) return;
    if (
        (refs.lastPlayingStateRef.current || isPlaying) &&
        !audioEngine.isPlaying()
    ) {
        applyCurrentOutputState();
        audioEngine.play();
    }
}

function startSelection(options: LoadTransition, mediaId: string) {
    const { refs } = options;
    refs.isLoadingRef.current = true;
    refs.loadingPlayChoiceRef.current = options.isPlaying;
    refs.recoverablePlayErrorPendingRef.current = false;
    refs.activeEngineTrackIdRef.current = null;
    refs.activeEngineLoadIdRef.current = -1;
    refs.lastTrackIdRef.current = mediaId;
    refs.loadIdRef.current += 1;
    refs.desiredLoadPlayRef.current = null;
    refs.cancelledLoadPlayIdRef.current = null;
    const hasAdvancePlayIntent = isAdvancePlayIntentFresh(
        refs.advancePlayIntentAtMsRef.current,
        Date.now(),
    );
    refs.advancePlayIntentAtMsRef.current = null;
    if (consumePlaybackAdvanceOrigin()?.origin === "manual") {
        refs.consecutiveErrorBreakerRef.current.reset();
    }
    refs.loadTimeoutRetryCountRef.current = 0;
    options.markStartupStabilityWindow(options.trackId, "track_load_started");
    playbackStateMachine.forceTransition("LOADING");
    return { thisLoadId: refs.loadIdRef.current, hasAdvancePlayIntent };
}

/** Starts one load generation, or handles a cleared or unchanged selection in place. */
export function beginPlaybackLoad(options: LoadTransition) {
    const { refs, currentMediaId } = options;
    if (!currentMediaId) {
        clearMedia(options);
        return null;
    }
    const previousMediaId = refs.lastTrackIdRef.current;
    if (currentMediaId === previousMediaId) {
        resumeCurrentMedia(options);
        return null;
    }
    refs.trackEndWatchdogRef.current?.clear();
    if (
        shouldPreemptInFlightAudioLoad({
            currentMediaId,
            previousMediaId,
            isLoading: refs.isLoadingRef.current,
        })
    ) {
        retirePlaybackLoad(options);
    } else if (previousMediaId !== null) {
        clearLoadAttempt(refs);
        audioEngine.stop();
        refs.activeEngineTrackIdRef.current = null;
    }
    if (refs.isLoadingRef.current) return null;
    return startSelection(options, currentMediaId);
}
