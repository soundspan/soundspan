import { useEffect, useLayoutEffect } from "react";
import { api } from "@/lib/api";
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

/** Synchronizes cache, intent, and output controls with the audio engine. */
export function usePlaybackControlSync({
    refs,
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
}: UsePlaybackControlSyncOptions): void {
    const {
        lastPlayingStateRef,
        desiredLoadPlayRef,
        isLoadingRef,
        loadIdRef,
        cancelledLoadPlayIdRef,
        isUserInitiatedRef,
        consecutiveErrorBreakerRef,
        trackEndWatchdogRef,
        outputStateRef,
    } = refs;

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
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [isPlaying]);

    // Handle play/pause changes from UI
    // Skip if a track change is in progress -- the track-change effect handles playback.
    // This prevents doubled audio when next() sets both currentTrack and isPlaying simultaneously.
    useEffect(() => {
        if (!isPlaying) {
            const desiredLoadPlay = desiredLoadPlayRef.current;
            const shouldReportAutoplayConflict = Boolean(
                !isLoadingRef.current &&
                audioEngine.isPlaying() &&
                desiredLoadPlay?.shouldPlay &&
                desiredLoadPlay.loadId === loadIdRef.current &&
                Date.now() - desiredLoadPlay.decidedAtMs <=
                    AUTOPLAY_INTENT_CONFLICT_WINDOW_MS,
            );
            if (shouldReportAutoplayConflict && desiredLoadPlay) {
                logPlaybackClientMetric("player.autoplay_intent_conflict", {
                    loadId: desiredLoadPlay.loadId,
                });
            }
            desiredLoadPlayRef.current = null;
            cancelledLoadPlayIdRef.current = loadIdRef.current;
        }

        if (isLoadingRef.current) return;

        isUserInitiatedRef.current = true;

        if (isPlaying) {
            const advanceOrigin = consumePlaybackAdvanceOrigin();
            if (advanceOrigin?.origin === "manual") {
                consecutiveErrorBreakerRef.current.reset();
            }
            if (isPlaybackAutoRestartSuppressed()) return;
            applyCurrentOutputState();
            audioEngine.play();
            if (playbackType === "track" && currentTrack?.id) {
                scheduleStartupPlaybackRecovery(currentTrack.id);
            }
        } else {
            trackEndWatchdogRef.current?.clear();
            clearStartupPlaybackRecovery();
            audioEngine.pause();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [
        isPlaying,
        playbackType,
        currentTrack?.id,
        repeatMode,
        applyCurrentOutputState,
        scheduleStartupPlaybackRecovery,
        clearStartupPlaybackRecovery,
    ]);

    // Keep audio engine output state aligned with UI controls.
    useEffect(() => {
        outputStateRef.current = { volume, isMuted };
        applyCurrentOutputState();
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [volume, isMuted, applyCurrentOutputState]);
}
