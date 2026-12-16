import { useCallback, useEffect, useLayoutEffect } from "react";
import { api } from "@/lib/api";
import { getListenTogetherSessionSnapshot } from "@/lib/listen-together-session";
import type { DesiredLoadPlayIntent } from "./audioPlaybackOrchestratorTypes";
import type { Podcast, Track } from "@/lib/audio-state-context";
import { AUTOPLAY_INTENT_CONFLICT_WINDOW_MS } from "@/lib/audio-engine/audioPlaybackOrchestratorConstants";
import {
    audioEngine,
    logPlaybackClientMetric,
    orchestratorLogger,
} from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";
import { useLoudnessNormalization } from "./useLoudnessNormalization";
import {
    consumePlaybackAdvanceOrigin,
    isPlaybackAutoRestartSuppressed,
} from "@/lib/audio-engine/playbackAdvanceOrigin";

interface UsePlaybackControlSyncOptions {
    refs: PlaybackOrchestratorRefs;
    playbackType: "track" | "audiobook" | "podcast" | null;
    currentPodcast: Podcast | null;
    currentTrack: Track | null;
    isPlaying: boolean;
    repeatMode: "off" | "one" | "all";
    volume: number;
    isMuted: boolean;
    setCanSeek: (canSeek: boolean) => void;
    setDownloadProgress: (progress: number | null) => void;
    applyCurrentOutputState: () => void;
    scheduleStartupPlaybackRecovery: (
        trackId: string | null,
        recheckCount?: number,
    ) => void;
    clearStartupPlaybackRecovery: () => void;
}

type CacheControls = Pick<
    UsePlaybackControlSyncOptions,
    "setCanSeek" | "setDownloadProgress"
>;

function watchEpisodeCache(key: string, controls: CacheControls) {
    const [podcastId, episodeId] = key.split(":");
    const { setCanSeek, setDownloadProgress } = controls;
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    const check = async (initial: boolean) => {
        if (signal.aborted || pending) return;
        pending = true;
        try {
            const status = await api.getPodcastEpisodeCacheStatus(
                podcastId,
                episodeId,
                signal,
            );
            if (signal.aborted) return;
            setCanSeek(status.cached);
            const progress =
                status.downloadProgress ?? (status.downloading ? 0 : null);
            setDownloadProgress(status.cached ? null : progress);
            if (status.cached) clearInterval(timer);
        } catch {
            if (signal.aborted) return;
            orchestratorLogger.warn("Podcast cache status unavailable");
            setCanSeek(true);
            setDownloadProgress(null);
            // Preserve one scheduled retry when the initial check failed.
            if (!initial) clearInterval(timer);
        } finally {
            pending = false;
        }
    };
    const timer = setInterval(() => void check(false), 5000);
    void check(true);
    return () => {
        clearInterval(timer);
        controller.abort();
    };
}

function reportPauseConflict(
    intent: DesiredLoadPlayIntent | null,
    loadId: number,
) {
    if (!intent?.shouldPlay || intent.loadId !== loadId) return;
    if (Date.now() - intent.decidedAtMs > AUTOPLAY_INTENT_CONFLICT_WINDOW_MS)
        return;
    if (audioEngine.isPlaying()) {
        logPlaybackClientMetric("player.autoplay_intent_conflict", { loadId });
    }
}

function resumeAfterLoad(
    refs: Pick<
        PlaybackOrchestratorRefs,
        "desiredLoadPlayRef" | "cancelledLoadPlayIdRef"
    >,
    loadId: number,
) {
    const session = getListenTogetherSessionSnapshot();
    if (session?.groupId && !session.isHost) return;
    // The load listener owns seek-then-play. Requesting play on the engine
    // now can start a book or episode at zero before the seek.
    refs.cancelledLoadPlayIdRef.current = null;
    refs.desiredLoadPlayRef.current = {
        loadId,
        shouldPlay: true,
        decidedAtMs: Date.now(),
    };
}

function usePauseRequest({
    refs,
    clearStartupPlaybackRecovery,
}: UsePlaybackControlSyncOptions) {
    const {
        desiredLoadPlayRef,
        cancelledLoadPlayIdRef,
        isUserInitiatedRef,
        trackEndWatchdogRef,
        recoverablePlayErrorPendingRef,
    } = refs;
    return useCallback(
        (loadId: number, loading: boolean) => {
            const intent = desiredLoadPlayRef.current;
            desiredLoadPlayRef.current = null;
            cancelledLoadPlayIdRef.current = loadId;
            trackEndWatchdogRef.current?.clear();
            clearStartupPlaybackRecovery();
            // A blocked play shows a paused control while the browser owns
            // the gesture retry. A real pause would cancel that listener.
            if (recoverablePlayErrorPendingRef.current) return;
            if (!loading) {
                reportPauseConflict(intent, loadId);
                isUserInitiatedRef.current = true;
            }
            audioEngine.pause();
        },
        [
            desiredLoadPlayRef,
            cancelledLoadPlayIdRef,
            isUserInitiatedRef,
            trackEndWatchdogRef,
            recoverablePlayErrorPendingRef,
            clearStartupPlaybackRecovery,
        ],
    );
}

function usePlayRequest({
    refs,
    playbackType,
    currentTrack,
    applyCurrentOutputState,
    scheduleStartupPlaybackRecovery,
}: UsePlaybackControlSyncOptions) {
    const trackId = currentTrack?.id;
    const {
        desiredLoadPlayRef,
        cancelledLoadPlayIdRef,
        isUserInitiatedRef,
        consecutiveErrorBreakerRef,
        recoverablePlayErrorPendingRef,
    } = refs;
    return useCallback(
        (loadId: number, loading: boolean) => {
            const advanceOrigin = consumePlaybackAdvanceOrigin();
            if (advanceOrigin?.origin === "manual") {
                consecutiveErrorBreakerRef.current.reset();
            }
            if (isPlaybackAutoRestartSuppressed()) return;
            recoverablePlayErrorPendingRef.current = false;
            if (loading) {
                resumeAfterLoad(
                    { desiredLoadPlayRef, cancelledLoadPlayIdRef },
                    loadId,
                );
                return;
            }
            isUserInitiatedRef.current = true;
            applyCurrentOutputState();
            audioEngine.play();
            if (playbackType === "track" && trackId) {
                scheduleStartupPlaybackRecovery(trackId);
            }
        },
        [
            playbackType,
            trackId,
            applyCurrentOutputState,
            scheduleStartupPlaybackRecovery,
            desiredLoadPlayRef,
            cancelledLoadPlayIdRef,
            isUserInitiatedRef,
            consecutiveErrorBreakerRef,
            recoverablePlayErrorPendingRef,
        ],
    );
}

function usePlaybackRequests(options: UsePlaybackControlSyncOptions) {
    const { isPlaying, repeatMode, refs } = options;
    const { loadIdRef, isLoadingRef, loadingPlayChoiceRef } = refs;
    const play = usePlayRequest(options);
    const pause = usePauseRequest(options);
    useEffect(() => {
        const loading = isLoadingRef.current;
        // A queue advance may still show the previous element's pause.
        // Leave the selection in charge until the control changes.
        if (loading && loadingPlayChoiceRef.current === isPlaying) return;
        loadingPlayChoiceRef.current = isPlaying;
        const request = isPlaying ? play : pause;
        request(loadIdRef.current, loading);
    }, [
        isPlaying,
        repeatMode,
        play,
        pause,
        loadIdRef,
        isLoadingRef,
        loadingPlayChoiceRef,
    ]);
}

/** Synchronizes cache, intent, and output controls with the audio engine. */
export function usePlaybackControlSync(
    options: UsePlaybackControlSyncOptions,
): void {
    const {
        refs,
        playbackType,
        currentPodcast,
        isPlaying,
        volume,
        isMuted,
        setCanSeek,
        setDownloadProgress,
        applyCurrentOutputState,
    } = options;
    const { lastPlayingStateRef, outputStateRef } = refs;

    // Volume leveling (#526): keeps the gain factor applied by
    // applyCurrentOutputState in sync with the current track and user mode.
    useLoudnessNormalization({
        loudnessGainFactorRef: refs.loudnessGainFactorRef,
        applyCurrentOutputState,
    });

    const episode = playbackType === "podcast" ? currentPodcast?.id : null;
    useEffect(() => {
        if (episode)
            return watchEpisodeCache(episode, {
                setCanSeek,
                setDownloadProgress,
            });
        setCanSeek(true);
        setDownloadProgress(null);
    }, [episode, setCanSeek, setDownloadProgress]);

    // Keep lastPlayingStateRef always in sync
    useLayoutEffect(() => {
        lastPlayingStateRef.current = isPlaying;
    }, [isPlaying, lastPlayingStateRef]);

    usePlaybackRequests(options);

    // Keep audio engine output state aligned with UI controls.
    useEffect(() => {
        outputStateRef.current = { volume, isMuted };
        applyCurrentOutputState();
    }, [volume, isMuted, applyCurrentOutputState, outputStateRef]);
}
