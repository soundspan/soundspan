"use client";

import { useAudioState } from "@/lib/audio-state-context";
import { useAudioVolumeMode } from "@/lib/audio-volume-mode-context";
import { usePlaybackStatus } from "@/lib/audio-playback-context";
import { useAudioControls } from "@/lib/audio-controls-context";
import { PlaybackProgressSnapshot } from "@/components/player/PlaybackProgressSnapshot";
import { shouldAllowInitialPersistedTrackResume } from "@/lib/audio-load-preemption";
import {
    beginPlaybackLoad,
    clearLoadAttempt,
} from "./hooks/playbackLoadTransition";
import { api } from "@/lib/api";
import type { AudioEngineErrorPayload } from "@/lib/audio-engine/types";
import { restartPlaybackProgressConfirmation } from "@/lib/audio-engine/playbackProgressConfirmation";
import { resolveQueueAdvance } from "@/lib/audio/queue-advance-policy";
import {
    getListenTogetherSessionSnapshot,
    isListenTogetherActiveOrPending,
} from "@/lib/listen-together-session";
import { shouldAutoMatchVibeAtQueueEnd } from "./autoMatchVibePlayback";
import {
    resolveLoadAutoplayDecision,
    resolvePlaybackDuration,
    shouldAttemptRecoveryOnUnexpectedPause,
} from "./audioPlaybackOrchestratorPolicy";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import { useLatestRef } from "@/hooks/useLatestRef";
import {
    readPendingTrackStart,
    settlePendingTrackStart,
} from "@/lib/audio/pendingTrackStart";
import { readPersistedTrackPosition } from "@/lib/persisted-playback-position";
import { playbackStateMachine } from "@/lib/audio";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, memo } from "react";
import { toast } from "sonner";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import { resolveDirectTrackSourceType } from "@/lib/audio-engine/audioPlaybackTrackPolicy";
import { selectPlaybackLoadSource } from "./playbackLoadSource";
import {
    AUDIO_LOAD_RETRY_DELAY_MS,
    AUDIO_LOAD_TIMEOUT_MS,
    AUDIO_LOAD_TIMEOUT_RETRIES,
    STARTUP_AUDIBLE_THRESHOLD_SEC,
    TRACK_END_WATCHDOG_BOUNDARY_SEC,
    UNEXPECTED_PAUSE_RECOVERY_DEBOUNCE_MS,
    UNEXPECTED_PAUSE_RECOVERY_MAX_BUFFERED_AHEAD_SEC,
    UNEXPECTED_PAUSE_RECOVERY_MIN_SILENCE_MS,
} from "@/lib/audio-engine/audioPlaybackOrchestratorConstants";
import {
    audioEngine,
    logPlaybackClientMetric,
    orchestratorLogger,
    podcastDebugLog,
} from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { DesiredLoadPlayIntent } from "./hooks";
import * as H from "./hooks";
/**
 * AudioPlaybackOrchestrator - Unified audio playback using runtime audio engines
 * Handles: web playback, progress saving for audiobooks/podcasts
 * Browser media controls are handled separately by useMediaSession hook
 */
export const AudioPlaybackOrchestrator = memo(
    function AudioPlaybackOrchestrator() {
        const { keys } = usePlaybackStorage();
        const {
            currentTrack,
            currentAudiobook,
            currentPodcast,
            playbackType,
            repeatMode,
            setCurrentAudiobook,
            setCurrentTrack,
            setCurrentPodcast,
            setPlaybackType,
            queue,
            currentIndex,
            playOccurrence,
            isShuffle,
            shuffleIndices,
        } = useAudioState();
        const { volume, isMuted } = useAudioVolumeMode();
        // Playback context
        const {
            isPlaying,
            setCurrentTime,
            setCurrentTimeFromEngine,
            setDuration,
            setIsPlayingFromEngine: setIsPlaying,
            isBuffering,
            setIsBuffering,
            canSeek,
            setCanSeek,
            setDownloadProgress,
            setStreamProfile,
        } = usePlaybackStatus();
        const {
            pause,
            advanceQueue: next,
            startVibeMode,
            saveProgress,
            episodeSaves,
            seek,
            playQueueIndex,
        } = useAudioControls();
        const currentMediaId =
            currentTrack?.id ||
            currentAudiobook?.id ||
            currentPodcast?.id ||
            null;
        const queryClient = useQueryClient();
        const orchestratorRefs = H.usePlaybackOrchestratorRefs({
            currentTrack,
            playbackType,
            queueLength: queue.length,
            isPlaying,
            volume,
            isMuted,
        });
        const {
            lastTrackIdRef,
            hasSeenTrackLoadRef,
            lastPlayingStateRef,
            advancePlayIntentAtMsRef,
            progressSaveIntervalRef,
            isUserInitiatedRef,
            isLoadingRef,
            outputStateRef,
            loadIdRef,
            desiredLoadPlayRef,
            cancelledLoadPlayIdRef,
            loadTimeoutRef,
            loadTimeoutRetryCountRef,
            seekReloadInProgressRef,
            loadListenerRef,
            loadErrorListenerRef,
            lastPreloadedTrackIdRef,
            consecutiveErrorBreakerRef,
            playbackProgressConfirmationRef,
            wasPlayingWhenHiddenRef,
            currentTrackRef,
            currentTimeSnapshotRef,
            currentTimeSnapshotTrackIdRef,
            playbackTypeRef,
            activeEngineTrackIdRef,
            activeEngineLoadIdRef,
            engineEventHandlersRef,
            recoverablePlayErrorPendingRef,
            unexpectedPauseRecoveryTimeoutRef,
            lastTrackTimeUpdateAtMsRef,
            ytMusicAuthenticatedRef,
            lastHandledTrackEndRef,
            trackEndWatchdogRef,
            howlerLoadStartMsRef,
            heartbeatRef,
        } = orchestratorRefs;
        const applyCurrentOutputState = H.useApplyCurrentOutputState({
            refs: orchestratorRefs,
        });
        const { markStartupStabilityWindow, noteStartupProgress } =
            H.useStartupStability({ refs: orchestratorRefs });
        const playbackRecoveryHelpers = H.usePlaybackRecoveryHelpers({
            refs: orchestratorRefs,
        });
        const {
            clearPendingTrackErrorSkip,
            clearUnexpectedPauseRecoveryCheck,
            resolveBufferedAheadSec,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
            settleTransientRecoveryAfterLoad,
        } = playbackRecoveryHelpers;
        const {
            scheduleStartupPlaybackRecovery,
            requestListenTogetherFollowerRecovery,
            scheduleTrackErrorSkip,
            attemptTransientTrackRecovery,
        } = H.useTrackRecovery({
            refs: orchestratorRefs,
            playbackRecoveryHelpers,
            next,
            setCurrentTime,
            setIsBuffering,
        });
        const { startWhenAvailable, recoverFailedSource } = H.useDevicePlayback(
            {
                refs: orchestratorRefs,
                playbackType,
                currentTrack,
                currentAudiobook,
                currentPodcast,
                queue,
                currentIndex,
                isShuffle,
                shuffleIndices,
                repeatMode,
                isPlaying,
                setCurrentTrack,
                setCurrentAudiobook,
                setCurrentPodcast,
                setIsPlaying,
                setIsBuffering,
                playQueueIndex,
            },
        );
        H.useYtMusicAuth(ytMusicAuthenticatedRef);
        const requestAutoMatchVibe = H.useAutoMatchVibe({
            refs: orchestratorRefs,
            startVibeMode,
        });
        H.usePlaybackStateSync({
            refs: orchestratorRefs,
            playbackRecoveryHelpers,
            currentTrack,
            playbackType,
            queueLength: queue.length,
            playOccurrence,
            setStreamProfile,
        });
        H.useQueueRecoveryEffects({
            refs: orchestratorRefs,
            playbackType,
            queueLength: queue.length,
            currentIndex,
            isShuffle,
            shuffleIndices,
            repeatMode,
            currentTrack,
            requestAutoMatchVibe,
            clearPendingTrackErrorSkip,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
        });
        H.usePlaybackWatchdogs({
            refs: orchestratorRefs,
            trackRecovery: {
                scheduleStartupPlaybackRecovery,
                requestListenTogetherFollowerRecovery,
                scheduleTrackErrorSkip,
                attemptTransientTrackRecovery,
            },
            isPlaying,
            isBuffering,
            setIsBuffering,
            setIsPlaying,
        });
        H.usePlaybackMetadataSync({
            queryClient,
            playbackType,
            currentTrack,
            currentAudiobook,
            currentPodcast,
            setDuration,
        });
        const { saveAudiobookProgress, savePodcastProgress } =
            H.useProgressSaveCallbacks({
                currentAudiobook,
                currentPodcast,
                isBuffering,
                saveProgress,
            });
        // Refresh event behavior after every render without detaching listeners.
        useLayoutEffect(() => {
            const handleTimeUpdate = (data: {
                timeSec: number;
                time?: number;
            }) => {
                const currentTimeValue =
                    typeof data.timeSec === "number"
                        ? data.timeSec
                        : (data.time ?? 0);
                const invocationTrackId =
                    playbackType === "track"
                        ? (currentTrack?.id ?? null)
                        : null;
                // Respect the seek lock and reject stale prior-track callbacks.
                // Loading may still expose the prior position before load replaces
                // the source, so engine time must not update UI in that window.
                if (!isLoadingRef.current) {
                    setCurrentTimeFromEngine(
                        currentTimeValue,
                        invocationTrackId,
                    );
                }
                if (playbackTypeRef.current === "track") {
                    const liveTrackId = currentTrackRef.current?.id ?? null;
                    // Real progress can precede the synthetic load callback. Treat it
                    // as loaded so startup retries do not restart healthy playback.
                    if (
                        isLoadingRef.current &&
                        liveTrackId &&
                        currentTimeValue >= STARTUP_AUDIBLE_THRESHOLD_SEC
                    ) {
                        if (loadTimeoutRef.current) {
                            clearTimeout(loadTimeoutRef.current);
                            loadTimeoutRef.current = null;
                        }
                        loadTimeoutRetryCountRef.current = 0;
                        isLoadingRef.current = false;
                        activeEngineTrackIdRef.current = liveTrackId;
                        activeEngineLoadIdRef.current = loadIdRef.current;
                        logPlaybackClientMetric(
                            "session.startup_timeout_skip",
                            {
                                trackId: liveTrackId,
                                sourceType: currentTrackRef.current
                                    ? resolveDirectTrackSourceType(
                                          currentTrackRef.current,
                                      )
                                    : "unknown",
                                reason: "progress_before_load_event",
                            },
                        );
                    }

                    lastTrackTimeUpdateAtMsRef.current = Date.now();
                    if (audioEngine.isPlaying()) {
                        clearUnexpectedPauseRecoveryCheck();
                    }
                    noteStartupProgress(liveTrackId, currentTimeValue);

                    const durationSec = audioEngine.getDuration();
                    const isEndAdjacent =
                        !isLoadingRef.current &&
                        Boolean(liveTrackId) &&
                        Number.isFinite(durationSec) &&
                        durationSec > 0 &&
                        durationSec - currentTimeValue <=
                            TRACK_END_WATCHDOG_BOUNDARY_SEC;
                    if (isEndAdjacent && liveTrackId) {
                        trackEndWatchdogRef.current?.arm({
                            trackId: liveTrackId,
                            loadId: loadIdRef.current,
                            statusWasPlaying:
                                audioEngine.isPlaying() ||
                                playbackStateMachine.isPlaying ||
                                isPlaying ||
                                lastPlayingStateRef.current,
                        });
                    } else {
                        trackEndWatchdogRef.current?.clear();
                    }
                }

                // Notify heartbeat of progress to detect stalls
                heartbeatRef.current?.notifyProgress(currentTimeValue);
            };

            const handleLoad = (data: {
                durationSec: number;
                duration?: number;
            }) => {
                trackEndWatchdogRef.current?.clear();
                const loadedDuration =
                    typeof data.durationSec === "number"
                        ? data.durationSec
                        : (data.duration ?? 0);
                const metadataDuration =
                    currentTrack?.duration ||
                    currentAudiobook?.duration ||
                    currentPodcast?.duration ||
                    0;
                const isRemote =
                    currentTrack?.streamSource === "tidal" ||
                    currentTrack?.streamSource === "youtube";
                setDuration(
                    resolvePlaybackDuration({
                        loadedDurationSec: loadedDuration,
                        metadataDurationSec: metadataDuration,
                        isRemoteStream: isRemote,
                    }),
                );
                settleTransientRecoveryAfterLoad();

                const desiredLoadPlay = desiredLoadPlayRef.current;
                const shouldPlayAfterLoad = Boolean(
                    desiredLoadPlay?.shouldPlay &&
                    desiredLoadPlay.loadId === loadIdRef.current,
                );

                // Autoplaying loads remain transitional until the engine's play
                // event lands. READY deliberately means the load should stay paused.
                if (
                    playbackStateMachine.getState() === "LOADING" &&
                    !shouldPlayAfterLoad
                ) {
                    playbackStateMachine.transition("READY");
                }

                if (
                    playbackType === "track" &&
                    currentTrack?.id &&
                    (lastPlayingStateRef.current ||
                        isPlaying ||
                        shouldPlayAfterLoad)
                ) {
                    scheduleStartupPlaybackRecovery(currentTrack.id);
                }

                if (howlerLoadStartMsRef.current > 0) {
                    const durationMs =
                        Date.now() - howlerLoadStartMsRef.current;
                    howlerLoadStartMsRef.current = 0;
                    logPlaybackClientMetric("player.engine_startup", {
                        durationMs,
                        trackId: currentTrack?.id ?? null,
                        sourceType: currentTrack
                            ? resolveDirectTrackSourceType(currentTrack)
                            : "unknown",
                        playbackType,
                    });
                }
            };

            const rejectTrackEnd = (
                reason:
                    | "engine_source_loading"
                    | "stale_engine_load"
                    | "stale_engine_track"
                    | "duplicate_end",
                details: Record<string, unknown> = {},
            ): void => {
                const fields = {
                    reason,
                    currentTrackId: currentTrackRef.current?.id ?? null,
                    activeEngineTrackId: activeEngineTrackIdRef.current,
                    activeLoadId: activeEngineLoadIdRef.current,
                };
                orchestratorLogger.warn("Rejected track end event", {
                    ...fields,
                    ...details,
                });
                logPlaybackClientMetric("player.track_end_rejected", fields);
            };

            const handleEnd = (viaWatchdog: boolean = false) => {
                const isListenTogether = Boolean(
                    getListenTogetherSessionSnapshot()?.groupId,
                );
                const currentTrackId = currentTrackRef.current?.id ?? null;
                const advanceEndedTrack = (): void => {
                    advancePlayIntentAtMsRef.current = Date.now();
                    logPlaybackClientMetric("player.track_end_advanced", {
                        trackId: currentTrackId,
                        viaWatchdog,
                    });
                    next(null);
                };
                if (playbackType === "track") {
                    if (isLoadingRef.current) {
                        rejectTrackEnd("engine_source_loading", {
                            currentLoadId: loadIdRef.current,
                        });
                        return;
                    }

                    // Guard: stale end event from a previous load cycle
                    if (activeEngineLoadIdRef.current !== loadIdRef.current) {
                        rejectTrackEnd("stale_engine_load", {
                            currentLoadId: loadIdRef.current,
                        });
                        return;
                    }
                    const activeEngineTrackId = activeEngineTrackIdRef.current;
                    if (
                        currentTrackId &&
                        activeEngineTrackId &&
                        currentTrackId !== activeEngineTrackId
                    ) {
                        rejectTrackEnd("stale_engine_track");
                        return;
                    }

                    const activeLoadId = loadIdRef.current;
                    const now = Date.now();
                    const lastHandled = lastHandledTrackEndRef.current;
                    if (repeatMode !== "one") {
                        if (
                            currentTrackId &&
                            lastHandled.trackId === currentTrackId &&
                            lastHandled.loadId === activeLoadId &&
                            now - lastHandled.handledAtMs < 1500
                        ) {
                            rejectTrackEnd("duplicate_end", {
                                sinceLastHandledMs:
                                    now - lastHandled.handledAtMs,
                            });
                            return;
                        }
                        lastHandledTrackEndRef.current = {
                            trackId: currentTrackId,
                            loadId: activeLoadId,
                            handledAtMs: now,
                        };
                    }
                    trackEndWatchdogRef.current?.clear();
                    H.reportTrackEnd();
                }

                // Save final progress for audiobooks/podcasts
                if (playbackType === "audiobook" && currentAudiobook) {
                    saveAudiobookProgress(true);
                } else if (playbackType === "podcast" && currentPodcast) {
                    savePodcastProgress(true);
                }

                // Handle track advancement based on playback type
                if (playbackType === "podcast") {
                    // Episodes advance through the same unified mixed-media queue
                    // as tracks; pause when the queue has nowhere left to go.
                    const podcastAdvance = resolveQueueAdvance({
                        action: "next",
                        queue,
                        currentIndex,
                        isShuffle,
                        shuffleIndices,
                        repeatMode,
                    });
                    if (podcastAdvance.kind === "stop") {
                        pause();
                    } else {
                        advancePlayIntentAtMsRef.current = Date.now();
                        next(null);
                    }
                } else if (playbackType === "audiobook") {
                    pause();
                } else if (playbackType === "track") {
                    if (repeatMode === "one" && !isListenTogether) {
                        playbackProgressConfirmationRef.current =
                            restartPlaybackProgressConfirmation(
                                currentTrack?.id ?? null,
                            );
                        audioEngine.seek(0);
                        audioEngine.play();
                    } else {
                        H.preloadAtTrackEnd({
                            playbackType,
                            repeatMode,
                            isListenTogether,
                            isLoading: isLoadingRef.current,
                            queue,
                            currentIndex,
                            isShuffle,
                            shuffleIndices,
                            youtubeLinked: ytMusicAuthenticatedRef.current,
                        });

                        const shouldAutoMatchVibe =
                            shouldAutoMatchVibeAtQueueEnd({
                                playbackType,
                                queueLength: queue.length,
                                currentIndex,
                                isShuffle,
                                shuffleIndices,
                                repeatMode,
                                isListenTogether,
                            });

                        if (!shouldAutoMatchVibe || !currentTrack?.id) {
                            advanceEndedTrack();
                            return;
                        }

                        const endedTrackId = currentTrack.id;
                        void requestAutoMatchVibe(endedTrackId, {
                            force: true,
                        }).finally(() => {
                            if (currentTrackRef.current?.id !== endedTrackId)
                                return;
                            advanceEndedTrack();
                        });
                    }
                } else {
                    pause();
                }
            };

            const handleError = async (data: AudioEngineErrorPayload) => {
                const isRecoverablePlayError =
                    data.code === "NotAllowedError" ||
                    data.recoverable === true;
                if (isRecoverablePlayError) {
                    orchestratorLogger.warn(
                        "Playback deferred for browser-owned recovery",
                        {
                            code: data.code ?? null,
                            recoverable: data.recoverable === true,
                            trackId: currentTrackRef.current?.id ?? null,
                        },
                    );
                    howlerLoadStartMsRef.current = 0;
                    recoverablePlayErrorPendingRef.current = true;
                    isUserInitiatedRef.current = false;
                    playbackStateMachine.forceTransition("LOADING");
                    setIsPlaying(false);
                    setIsBuffering(true);
                    return;
                }

                sharedFrontendLogger.error(
                    "[AudioPlaybackOrchestrator] Playback error:",
                    data.error,
                );
                howlerLoadStartMsRef.current = 0;

                const errorMessage =
                    data.error instanceof Error
                        ? data.error.message
                        : String(data.error);
                const errorSourceType = currentTrack
                    ? resolveDirectTrackSourceType(currentTrack)
                    : "unknown";

                if (playbackType === "track") {
                    logPlaybackClientMetric("player.playback_error", {
                        trackId: currentTrack?.id ?? null,
                        sourceType: errorSourceType,
                        error: errorMessage,
                        stage: "pre_recovery",
                    });
                    const failedTrackId = currentTrack?.id ?? null;
                    const isTransientRecoveryScheduled =
                        attemptTransientTrackRecovery(
                            failedTrackId,
                            data.error,
                        );

                    if (isTransientRecoveryScheduled) {
                        logPlaybackClientMetric("player.rebuffer", {
                            reason: "transient_track_recovery",
                            trackId: failedTrackId,
                            sourceType: errorSourceType,
                        });
                        playbackStateMachine.forceTransition("LOADING");
                        setIsBuffering(true);
                        return;
                    }
                }

                // Transition state machine to ERROR
                playbackStateMachine.forceTransition("ERROR", {
                    error: errorMessage,
                });

                // Show a descriptive toast for YouTube-sourced tracks that fail
                if (
                    playbackType === "track" &&
                    (currentTrack?.streamSource === "youtube" ||
                        currentTrack?.streamSource === "youtube-direct")
                ) {
                    const source =
                        currentTrack.streamSource === "youtube-direct"
                            ? "YouTube"
                            : "YouTube Music";
                    toast.error(
                        `Couldn't stream "${currentTrack.title}" from ${source} — it may be age-restricted or unavailable.`,
                        { duration: 5000 },
                    );
                }

                setIsPlaying(false);
                setIsBuffering(false);
                logPlaybackClientMetric("player.playback_error", {
                    trackId: currentTrack?.id ?? null,
                    sourceType: errorSourceType,
                    error: errorMessage,
                    stage:
                        playbackType === "track"
                            ? "fatal_after_recovery"
                            : "fatal",
                });
                recoverablePlayErrorPendingRef.current = false;
                isUserInitiatedRef.current = false;
                heartbeatRef.current?.stop();
                clearTransientTrackRecovery(true);

                if (playbackType === "track") {
                    const failedTrackId = currentTrack?.id ?? null;
                    const listenTogetherSession =
                        getListenTogetherSessionSnapshot();
                    if (listenTogetherSession?.groupId) {
                        if (scheduleTrackErrorSkip(failedTrackId)) return;
                        playbackStateMachine.forceTransition("LOADING");
                        setIsBuffering(true);
                        return;
                    }

                    if (queue.length > 1) {
                        scheduleTrackErrorSkip(failedTrackId);
                    } else {
                        clearPendingTrackErrorSkip();
                        // Preserve the current track on network errors so iOS
                        // foreground recovery can retry playback when the user
                        // returns to the app (MEDIA_ERR_NETWORK = code 2).
                        // AudioEngineErrorPayload.code is always string (adapters
                        // convert numeric MediaError codes to strings).
                        const errorPayload = data as {
                            error: unknown;
                            code?: string;
                        };
                        const isNetworkError =
                            errorMessage.includes("network") ||
                            errorMessage.includes("MEDIA_ERR_NETWORK") ||
                            errorPayload.code === "2";
                        if (!isNetworkError) {
                            lastTrackIdRef.current = null;
                            isLoadingRef.current = false;
                            setCurrentTrack(null);
                            setPlaybackType(null);
                        }
                    }
                } else if (playbackType === "audiobook") {
                    clearPendingTrackErrorSkip();
                    setCurrentAudiobook(null);
                    setPlaybackType(null);
                } else if (playbackType === "podcast") {
                    clearPendingTrackErrorSkip();
                    setCurrentPodcast(null);
                    setPlaybackType(null);
                }
            };

            const handlePlay = () => {
                // Transition state machine to PLAYING
                playbackStateMachine.transition("PLAYING");
                clearUnexpectedPauseRecoveryCheck();
                clearPendingTrackErrorSkip();
                clearStartupPlaybackRecovery();
                clearTransientTrackRecovery(true);
                if (recoverablePlayErrorPendingRef.current) {
                    recoverablePlayErrorPendingRef.current = false;
                    setIsBuffering(false);
                }
                if (playbackTypeRef.current === "track") {
                    lastTrackTimeUpdateAtMsRef.current = Date.now();
                }

                if (!isUserInitiatedRef.current) {
                    setIsPlaying(true);
                }
                isUserInitiatedRef.current = false;
            };

            const handlePause = () => {
                trackEndWatchdogRef.current?.clear();
                if (isLoadingRef.current) return;
                if (seekReloadInProgressRef.current) return;
                clearUnexpectedPauseRecoveryCheck();

                const currentPositionSec = Math.max(
                    0,
                    typeof audioEngine.getActualCurrentTime === "function"
                        ? audioEngine.getActualCurrentTime()
                        : audioEngine.getCurrentTime(),
                );
                const durationSec = audioEngine.getDuration();
                const nearTrackEnd =
                    Number.isFinite(durationSec) &&
                    durationSec > 0 &&
                    durationSec - currentPositionSec <= 0.75;
                const hasPlayIntent =
                    playbackStateMachine.isPlaying ||
                    isPlaying ||
                    lastPlayingStateRef.current;
                const isNonUserPause = !isUserInitiatedRef.current;

                // In a listen-together session as a follower, the host heartbeat
                // mechanism handles playback recovery. Independent pause recovery
                // would race with it and cause overlapping audio.
                const ltSession = getListenTogetherSessionSnapshot();
                const isListenTogetherFollower = Boolean(
                    ltSession?.groupId && !ltSession.isHost,
                );

                const shouldAttemptUnexpectedPauseRecovery =
                    playbackType === "track" &&
                    isNonUserPause &&
                    hasPlayIntent &&
                    !nearTrackEnd &&
                    !isListenTogetherFollower;

                if (shouldAttemptUnexpectedPauseRecovery) {
                    const pauseObservedAtMs = Date.now();
                    const pausedTrackId = currentTrack?.id ?? null;

                    const finalizeAsRegularPause = () => {
                        if (playbackStateMachine.isPlaying) {
                            playbackStateMachine.transition("READY");
                        }
                        if (!isUserInitiatedRef.current) {
                            setIsPlaying(false);
                        }
                    };

                    const runUnexpectedPauseRecoveryCheck = () => {
                        unexpectedPauseRecoveryTimeoutRef.current = null;

                        if (
                            playbackTypeRef.current !== "track" ||
                            seekReloadInProgressRef.current ||
                            isLoadingRef.current
                        ) {
                            return;
                        }

                        const liveTrackId = currentTrackRef.current?.id ?? null;
                        if (!liveTrackId || liveTrackId !== pausedTrackId) {
                            return;
                        }

                        const stillPaused = !audioEngine.isPlaying();
                        if (!stillPaused) {
                            return;
                        }

                        const silenceSinceTimeUpdateMs = Math.max(
                            0,
                            Date.now() - lastTrackTimeUpdateAtMsRef.current,
                        );
                        if (
                            silenceSinceTimeUpdateMs <
                            UNEXPECTED_PAUSE_RECOVERY_MIN_SILENCE_MS
                        ) {
                            const remainingSilenceMs =
                                UNEXPECTED_PAUSE_RECOVERY_MIN_SILENCE_MS -
                                silenceSinceTimeUpdateMs;
                            unexpectedPauseRecoveryTimeoutRef.current =
                                setTimeout(
                                    runUnexpectedPauseRecoveryCheck,
                                    Math.min(
                                        UNEXPECTED_PAUSE_RECOVERY_DEBOUNCE_MS,
                                        Math.max(remainingSilenceMs, 50),
                                    ),
                                );
                            return;
                        }

                        const bufferedAheadSec = resolveBufferedAheadSec();
                        const hasBufferedAheadMeasurement =
                            Number.isFinite(bufferedAheadSec);
                        const hasLowBufferedAhead =
                            shouldAttemptRecoveryOnUnexpectedPause(
                                bufferedAheadSec,
                                UNEXPECTED_PAUSE_RECOVERY_MAX_BUFFERED_AHEAD_SEC,
                            );

                        if (!hasBufferedAheadMeasurement) {
                            logPlaybackClientMetric("player.unexpected_pause", {
                                reason: "pause_without_buffered_ahead_measurement",
                                trackId: liveTrackId,
                                sourceType: currentTrackRef.current
                                    ? resolveDirectTrackSourceType(
                                          currentTrackRef.current,
                                      )
                                    : "unknown",
                                hasPlayIntent,
                                nearTrackEnd,
                                bufferedAheadSec,
                                silenceSinceTimeUpdateMs,
                            });
                            finalizeAsRegularPause();
                            return;
                        }

                        if (!hasLowBufferedAhead) {
                            logPlaybackClientMetric("player.unexpected_pause", {
                                reason: "pause_with_buffered_ahead",
                                trackId: liveTrackId,
                                sourceType: currentTrackRef.current
                                    ? resolveDirectTrackSourceType(
                                          currentTrackRef.current,
                                      )
                                    : "unknown",
                                hasPlayIntent,
                                nearTrackEnd,
                                bufferedAheadSec,
                                silenceSinceTimeUpdateMs,
                            });
                            finalizeAsRegularPause();
                            return;
                        }

                        const pauseError = new Error(
                            "Playback paused unexpectedly while track intent is playing",
                        );
                        logPlaybackClientMetric("player.unexpected_pause", {
                            reason: "engine_pause_while_play_intent_stall_confirmed",
                            trackId: liveTrackId,
                            sourceType: currentTrackRef.current
                                ? resolveDirectTrackSourceType(
                                      currentTrackRef.current,
                                  )
                                : "unknown",
                            hasPlayIntent,
                            nearTrackEnd,
                            bufferedAheadSec,
                            silenceSinceTimeUpdateMs,
                            debounceElapsedMs: Math.max(
                                0,
                                Date.now() - pauseObservedAtMs,
                            ),
                            stateMachineState: playbackStateMachine.getState(),
                            uiIsPlaying: isPlaying,
                        });
                        setIsBuffering(true);
                        playbackStateMachine.forceTransition("LOADING");
                        const didScheduleTransientRecovery =
                            attemptTransientTrackRecovery(
                                liveTrackId,
                                pauseError,
                            );
                        if (didScheduleTransientRecovery) {
                            return;
                        }

                        setIsPlaying(false);
                        setIsBuffering(false);
                        playbackStateMachine.forceTransition("READY");
                    };

                    unexpectedPauseRecoveryTimeoutRef.current = setTimeout(
                        runUnexpectedPauseRecoveryCheck,
                        UNEXPECTED_PAUSE_RECOVERY_DEBOUNCE_MS,
                    );
                    isUserInitiatedRef.current = false;
                    return;
                }
                if (isNonUserPause && playbackType === "track") {
                    logPlaybackClientMetric("player.unexpected_pause", {
                        reason: nearTrackEnd
                            ? "pause_near_track_end"
                            : "pause_without_play_intent",
                        trackId: currentTrack?.id ?? null,
                        sourceType: currentTrack
                            ? resolveDirectTrackSourceType(currentTrack)
                            : "unknown",
                        hasPlayIntent,
                        nearTrackEnd,
                        stateMachineState: playbackStateMachine.getState(),
                        uiIsPlaying: isPlaying,
                    });
                }

                // Transition state machine to READY (paused)
                if (playbackStateMachine.isPlaying) {
                    playbackStateMachine.transition("READY");
                }

                if (!isUserInitiatedRef.current) {
                    setIsPlaying(false);
                }
                isUserInitiatedRef.current = false;
            };
            engineEventHandlersRef.current = {
                handleTimeUpdate,
                handleLoad,
                handleEnd,
                handleError: (data) =>
                    recoverFailedSource(data) || handleError(data),
                handlePlay,
                handlePause,
                cleanup: clearUnexpectedPauseRecoveryCheck,
            };
        });
        H.useAudioEngineBindings({ refs: orchestratorRefs });
        H.useForegroundRecovery({
            currentAudiobook,
            currentPodcast,
            next,
            setIsBuffering,
            wasPlayingWhenHiddenRef,
            consecutiveErrorBreakerRef,
            currentTrackRef,
            playbackTypeRef,
            loadIdRef,
            lastHandledTrackEndRef,
            activeEngineTrackIdRef,
            activeEngineLoadIdRef,
            advancePlayIntentAtMsRef,
            trackEndWatchdogRef,
        });
        // A load can finish after the listener selects another occurrence or seeks.
        const liveOccurrenceRef = useLatestRef({
            trackId: playbackType === "audiobook" ? null : currentMediaId,
            playOccurrence,
        });
        const moveLoadedTrack = H.useRepeatedSelection(
            orchestratorRefs,
            liveOccurrenceRef,
        );
        // Load and play audio when the track or the selected entry changes
        useEffect(() => {
            // Keep queue-triggered loads aligned with the latest UI output state,
            // even when track and volume updates are committed in the same render.
            outputStateRef.current = { volume, isMuted };

            // The song can already be loaded. Move it before it plays.
            moveLoadedTrack(currentMediaId);

            const load = beginPlaybackLoad({
                refs: orchestratorRefs,
                currentMediaId,
                trackId:
                    playbackType === "track"
                        ? (currentTrack?.id ?? null)
                        : null,
                isPlaying,
                applyCurrentOutputState,
                markStartupStabilityWindow,
                setStreamProfile,
                clearPendingTrackErrorSkip,
                clearStartupPlaybackRecovery,
                clearTransientTrackRecovery,
            });
            if (!load) return;
            const { thisLoadId, hasAdvancePlayIntent } = load;

            let trackStart = 0;
            if (playbackType === "track" && currentTrack) {
                const resume = shouldAllowInitialPersistedTrackResume({
                    isInitialTrackLoad: !hasSeenTrackLoadRef.current,
                    listenTogetherActiveOrPending:
                        isListenTogetherActiveOrPending(),
                });
                hasSeenTrackLoadRef.current = true;
                const continuedAt = readPendingTrackStart(
                    liveOccurrenceRef.current,
                );
                if (continuedAt !== null) trackStart = continuedAt;
                else if (resume)
                    trackStart = readPersistedTrackPosition(
                        keys,
                        currentTrack.id,
                    );
            }
            const source = selectPlaybackLoadSource(
                {
                    playbackType,
                    currentTrack,
                    currentAudiobook,
                    currentPodcast,
                },
                api,
                ytMusicAuthenticatedRef.current,
                trackStart,
            );
            if (source?.url) {
                const { startTime, format, profile } = source;
                setCurrentTime(Math.max(0, startTime));
                const wasEnginePlayingBeforeLoad = audioEngine.isPlaying();
                setDuration(
                    currentTrack?.duration ||
                        currentAudiobook?.duration ||
                        currentPodcast?.duration ||
                        0,
                );

                let capturedLoadPlayIntent: DesiredLoadPlayIntent | null = null;

                const startLoadAttempt = () => {
                    if (
                        loadIdRef.current !== thisLoadId ||
                        !isLoadingRef.current
                    )
                        return;
                    clearLoadAttempt(orchestratorRefs);

                    const deferAutoplay = startTime > 0;
                    if (!capturedLoadPlayIntent) {
                        const listenTogetherSnapshotForLoad =
                            getListenTogetherSessionSnapshot();
                        // Queued episodes already carry the listener's choice
                        // from the progress lookup, including an explicit pause.
                        const wasPlayingBeforeLoad =
                            playbackType === "podcast"
                                ? isPlaying
                                : lastPlayingStateRef.current ||
                                  wasEnginePlayingBeforeLoad;
                        const resolvedShouldAutoPlay =
                            resolveLoadAutoplayDecision({
                                wasPlayingBeforeLoad,
                                hasAdvancePlayIntent:
                                    playbackType !== "podcast" &&
                                    hasAdvancePlayIntent,
                                // Followers start playback via the LT play-at/delta
                                // resume, never from local state (audible-blip fix).
                                isListenTogetherFollower: Boolean(
                                    listenTogetherSnapshotForLoad?.groupId &&
                                    !listenTogetherSnapshotForLoad.isHost,
                                ),
                            });
                        const shouldAutoPlayOnLoad =
                            cancelledLoadPlayIdRef.current === thisLoadId
                                ? false
                                : resolvedShouldAutoPlay;
                        capturedLoadPlayIntent = {
                            loadId: thisLoadId,
                            shouldPlay: shouldAutoPlayOnLoad,
                            decidedAtMs: Date.now(),
                        };
                        desiredLoadPlayRef.current = capturedLoadPlayIntent;
                        logPlaybackClientMetric(
                            "player.load_autoplay_decision",
                            {
                                loadId: thisLoadId,
                                shouldAutoPlayOnLoad,
                                deferAutoplay,
                                hasAdvancePlayIntent,
                                wasPlayingBeforeLoad,
                                startTime,
                            },
                        );
                    }
                    const desiredLoadPlay = desiredLoadPlayRef.current;
                    const shouldAutoPlayOnLoad = Boolean(
                        desiredLoadPlay?.shouldPlay &&
                        desiredLoadPlay.loadId === thisLoadId,
                    );

                    howlerLoadStartMsRef.current = Date.now();
                    // When resuming from a non-zero position, defer autoplay to
                    // handleLoaded so the seek completes before playback starts.
                    // Passing autoplay=true here would cause Howler's onload to
                    // play() from position 0 before handleLoaded can seek,
                    // producing overlapping audio streams.
                    const savedProfile = H.loadPlaybackSource(
                        source,
                        playbackType === "track"
                            ? (currentTrack?.id ?? null)
                            : null,
                        deferAutoplay ? false : shouldAutoPlayOnLoad,
                    );
                    setStreamProfile(savedProfile ?? profile);
                    applyCurrentOutputState();

                    if (playbackType === "podcast" && currentPodcast) {
                        podcastDebugLog("audioEngine.load()", {
                            format,
                            startTime,
                            loadId: thisLoadId,
                            attempt: loadTimeoutRetryCountRef.current + 1,
                        });
                    }

                    const handleLoaded = () => {
                        if (loadIdRef.current !== thisLoadId) return;

                        if (loadTimeoutRef.current) {
                            clearTimeout(loadTimeoutRef.current);
                            loadTimeoutRef.current = null;
                        }
                        loadTimeoutRetryCountRef.current = 0;
                        isLoadingRef.current = false;
                        activeEngineTrackIdRef.current =
                            playbackType === "track" && currentTrack
                                ? currentTrack.id
                                : null;
                        activeEngineLoadIdRef.current =
                            playbackType === "track" && currentTrack
                                ? thisLoadId
                                : -1;

                        const continuedAt = settlePendingTrackStart(
                            liveOccurrenceRef.current,
                        );
                        const resumeAt = continuedAt ?? startTime;
                        // The engine can hold an earlier seek, so zero is explicit.
                        if (resumeAt > 0 || continuedAt !== null) {
                            audioEngine.seek(resumeAt);
                            setCurrentTime(resumeAt);
                        }

                        applyCurrentOutputState();
                        if (playbackType === "podcast" && currentPodcast) {
                            podcastDebugLog("loaded", {
                                loadId: thisLoadId,
                                durationEngine: audioEngine.getDuration(),
                                engineTime: audioEngine.getCurrentTime(),
                                actualTime: audioEngine.getActualCurrentTime(),
                                startTime,
                                canSeek,
                            });
                        }

                        const listenTogetherSnapshotAtLoaded =
                            getListenTogetherSessionSnapshot();
                        const desiredLoadPlay = desiredLoadPlayRef.current;
                        const shouldAutoPlay = Boolean(
                            desiredLoadPlay?.shouldPlay &&
                            desiredLoadPlay.loadId === thisLoadId &&
                            // Same follower rule as the load-time decision: the
                            // deferred (seek-then-play) path must not start
                            // follower playback from local state either.
                            !(
                                listenTogetherSnapshotAtLoaded?.groupId &&
                                !listenTogetherSnapshotAtLoaded.isHost
                            ),
                        );

                        if (shouldAutoPlay) {
                            setIsPlaying(true);
                            if (!audioEngine.isPlaying()) {
                                applyCurrentOutputState();
                                audioEngine.play();
                            }
                        }

                        clearLoadAttempt(orchestratorRefs);
                    };

                    const handleLoadError = (loadError?: unknown) => {
                        if (loadIdRef.current !== thisLoadId) return;
                        clearLoadAttempt(orchestratorRefs);
                        const loadErrorMessage =
                            loadError instanceof Error
                                ? loadError.message
                                : String(loadError ?? "engine load error");
                        loadTimeoutRetryCountRef.current = 0;
                        isLoadingRef.current = false;
                        activeEngineTrackIdRef.current = null;
                        lastTrackIdRef.current = null;
                        playbackStateMachine.forceTransition("ERROR", {
                            error:
                                loadErrorMessage ||
                                "Audio failed while loading",
                            errorCode: 502,
                        });
                        setIsPlaying(false);
                        setIsBuffering(false);

                        // Show a descriptive toast for YouTube-sourced tracks that fail to load
                        if (
                            playbackType === "track" &&
                            (currentTrack?.streamSource === "youtube" ||
                                currentTrack?.streamSource === "youtube-direct")
                        ) {
                            const source =
                                currentTrack.streamSource === "youtube-direct"
                                    ? "YouTube"
                                    : "YouTube Music";
                            toast.error(
                                `Couldn't stream "${currentTrack.title}" from ${source} — it may be age-restricted or unavailable.`,
                                { duration: 5000 },
                            );
                        }
                    };

                    loadListenerRef.current = handleLoaded;
                    loadErrorListenerRef.current = handleLoadError;

                    audioEngine.on("load", handleLoaded);
                    audioEngine.on("loaderror", handleLoadError);

                    loadTimeoutRef.current = setTimeout(() => {
                        if (
                            loadIdRef.current !== thisLoadId ||
                            !isLoadingRef.current
                        ) {
                            return;
                        }

                        const retryAttempt =
                            loadTimeoutRetryCountRef.current + 1;
                        if (retryAttempt <= AUDIO_LOAD_TIMEOUT_RETRIES) {
                            loadTimeoutRetryCountRef.current = retryAttempt;
                            sharedFrontendLogger.warn(
                                `[AudioPlaybackOrchestrator] Audio load timed out after ${AUDIO_LOAD_TIMEOUT_MS}ms; retrying (${retryAttempt}/${AUDIO_LOAD_TIMEOUT_RETRIES})`,
                            );
                            clearLoadAttempt(orchestratorRefs);
                            audioEngine.stop();
                            playbackStateMachine.forceTransition("LOADING");
                            loadTimeoutRef.current = setTimeout(() => {
                                if (
                                    loadIdRef.current !== thisLoadId ||
                                    !isLoadingRef.current
                                ) {
                                    return;
                                }
                                startLoadAttempt();
                            }, AUDIO_LOAD_RETRY_DELAY_MS);
                            return;
                        }

                        sharedFrontendLogger.error(
                            `[AudioPlaybackOrchestrator] Audio load timed out after ${AUDIO_LOAD_TIMEOUT_MS}ms`,
                        );
                        loadTimeoutRetryCountRef.current = 0;
                        isLoadingRef.current = false;
                        activeEngineTrackIdRef.current = null;
                        lastTrackIdRef.current = null;
                        playbackStateMachine.forceTransition("ERROR", {
                            error: "Audio stream timed out while loading",
                            errorCode: 408,
                        });
                        setIsPlaying(false);
                        setIsBuffering(false);
                        clearLoadAttempt(orchestratorRefs);
                    }, AUDIO_LOAD_TIMEOUT_MS);
                };

                startWhenAvailable(startLoadAttempt, hasAdvancePlayIntent);
            } else {
                clearLoadAttempt(orchestratorRefs);
                loadTimeoutRetryCountRef.current = 0;
                isLoadingRef.current = false;
                activeEngineTrackIdRef.current = null;
            }
            // eslint-disable-next-line react-hooks/exhaustive-deps -- canSeek/isPlaying/setIsPlaying intentionally excluded: adding them would re-trigger audio loading on play/pause or seek state changes, breaking playback
        }, [
            currentTrack,
            currentAudiobook,
            currentPodcast,
            playbackType,
            setDuration,
            setStreamProfile,
            clearPendingTrackErrorSkip,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
            applyCurrentOutputState,
            markStartupStabilityWindow,
            keys,
            liveOccurrenceRef,
            playOccurrence,
            moveLoadedTrack,
        ]);
        H.useNextTrackPreload({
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
        });
        H.usePlaybackControlSync({
            refs: orchestratorRefs,
            playbackType,
            currentPodcast,
            currentTrack,
            isPlaying,
            repeatMode,
            volume,
            isMuted,
            setCanSeek,
            setDownloadProgress,
            applyCurrentOutputState,
            scheduleStartupPlaybackRecovery,
            clearStartupPlaybackRecovery,
        });
        H.usePodcastSeeking({
            refs: orchestratorRefs,
            playbackType,
            mediaId: currentMediaId,
            liveOccurrenceRef,
            setIsPlaying,
        });
        H.useProgressPersistence({
            playbackType,
            isPlaying,
            saveAudiobookProgress,
            savePodcastProgress,
            progressSaveIntervalRef,
            episode: playbackType === "podcast" ? currentPodcast : null,
            isLoadingRef,
            episodeSaves,
            seek,
        });
        H.usePlaybackUnmountCleanup({
            refs: orchestratorRefs,
            clearPendingTrackErrorSkip,
            clearStartupPlaybackRecovery,
            clearTransientTrackRecovery,
        });
        return (
            <PlaybackProgressSnapshot
                snapshotRef={currentTimeSnapshotRef}
                snapshotTrackIdRef={currentTimeSnapshotTrackIdRef}
                currentTrackRef={currentTrackRef}
                playbackType={playbackType}
            />
        );
    },
);
