import { useLayoutEffect, useRef } from "react";
import { api } from "@/lib/api";
import { audioSeekEmitter } from "@/lib/audio-seek-emitter";
import { AUDIO_LOAD_TIMEOUT_MS } from "@/lib/audio-engine/audioPlaybackOrchestratorConstants";
import { isSeekWithinTolerance } from "@/lib/audio-engine/playbackRecoveryPolicy";
import {
    audioEngine,
    orchestratorLogger,
    podcastDebugLog,
} from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";

type SeekRefs = Pick<
    PlaybackOrchestratorRefs,
    | "isSeekingRef"
    | "seekReloadListenerRef"
    | "seekReloadInProgressRef"
    | "lastPlayingStateRef"
>;

interface UsePodcastSeekingOptions {
    refs: SeekRefs;
    playbackType: "track" | "audiobook" | "podcast" | null;
    mediaId: string | null;
    setIsPlaying: (isPlaying: boolean) => void;
}

interface Seek {
    signal: AbortSignal;
    time: number;
    refs: SeekRefs;
    shouldResume: () => boolean;
    onResume: () => void;
}

const SCRUB_DELAY_MS = 150;
const LARGE_SKIP_SECONDS = 10;

function schedule(signal: AbortSignal, delay: number, action: () => void) {
    if (signal.aborted) return;
    const timer = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        if (!signal.aborted) action();
    }, delay);
    const cancel = () => clearTimeout(timer);
    signal.addEventListener("abort", cancel, { once: true });
}

function reportSeekFailure(signal: AbortSignal) {
    if (!signal.aborted) orchestratorLogger.warn("Audio seek failed");
}

async function resume(seek: Seek, reloaded: boolean) {
    if (seek.signal.aborted) return;
    if (reloaded) await audioEngine.seek(seek.time);
    if (seek.signal.aborted || !seek.shouldResume()) return;
    if (reloaded || !audioEngine.isPlaying()) await audioEngine.play();
    if (reloaded && !seek.signal.aborted && seek.shouldResume())
        seek.onResume();
}

function reloadForSeek(seek: Seek) {
    const { signal, refs } = seek;
    if (signal.aborted) return;
    const done = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", done);
        audioEngine.off("load", loaded);
        audioEngine.off("loaderror", failed);
        refs.seekReloadListenerRef.current = null;
        refs.seekReloadInProgressRef.current = false;
        refs.isSeekingRef.current = false;
    };
    const loaded = () => {
        done();
        void resume(seek, true).catch(() => reportSeekFailure(signal));
    };
    const failed = () => {
        done();
        reportSeekFailure(signal);
    };
    const timeout = setTimeout(failed, AUDIO_LOAD_TIMEOUT_MS);
    signal.addEventListener("abort", done, { once: true });
    refs.seekReloadListenerRef.current = loaded;
    // A progress refresh reruns the load effect. The seek owns playback
    // until this reload has settled, including across repeated scrubs.
    refs.isSeekingRef.current = true;
    refs.seekReloadInProgressRef.current = true;
    audioEngine.on("load", loaded);
    audioEngine.on("loaderror", failed);
    try {
        audioEngine.reload();
    } catch {
        failed();
    }
}

function checkCachedSeek(seek: Seek) {
    try {
        const actual = audioEngine.getActualCurrentTime();
        const reached = isSeekWithinTolerance(actual, seek.time);
        podcastDebugLog("seek result", { time: seek.time, actual, reached });
        if (reached) {
            void resume(seek, false).catch(() =>
                reportSeekFailure(seek.signal),
            );
        } else {
            reloadForSeek(seek);
        }
    } catch {
        reportSeekFailure(seek.signal);
    }
}

async function seekPodcast(key: string, seek: Seek) {
    const [podcastId, episodeId] = key.split(":");
    const { signal, time } = seek;
    let cached = false;
    try {
        const status = await api.getPodcastEpisodeCacheStatus(
            podcastId,
            episodeId,
            signal,
        );
        cached = status.cached;
    } catch {
        if (signal.aborted) return;
        orchestratorLogger.warn("Podcast cache status unavailable during seek");
    }
    if (signal.aborted) return;
    // Uncached streams rely on the browser's range request and buffering.
    await audioEngine.seek(time);
    if (cached) schedule(signal, SCRUB_DELAY_MS, () => checkCachedSeek(seek));
}

function seekDirect(seek: Seek) {
    const { signal, refs } = seek;
    refs.isSeekingRef.current = true;
    schedule(signal, 100, () => {
        refs.isSeekingRef.current = false;
    });
    try {
        void Promise.resolve(audioEngine.seek(seek.time)).catch(() =>
            reportSeekFailure(signal),
        );
    } catch {
        reportSeekFailure(signal);
    }
}

function watchSeeks(
    refs: SeekRefs,
    podcast: string | null,
    onResume: () => void,
) {
    let active: { controller: AbortController; seek: Seek } | undefined;
    let previousTime = audioEngine.getCurrentTime();
    const unsubscribe = audioSeekEmitter.subscribe((time) => {
        if (!Number.isFinite(time) || time < 0) return;
        // A reload temporarily stops the engine. Keep the original play intent
        // and deliver only the latest target when that same episode loads.
        if (active && refs.seekReloadInProgressRef.current) {
            active.seek.time = time;
            previousTime = time;
            return;
        }
        active?.controller.abort();
        const controller = new AbortController();
        const { signal } = controller;
        const wasPlaying = audioEngine.isPlaying();
        const intended = refs.lastPlayingStateRef.current;
        const shouldResume = () =>
            wasPlaying && (!intended || refs.lastPlayingStateRef.current);
        const seek = { signal, time, refs, shouldResume, onResume };
        active = { controller, seek };
        if (!podcast) return seekDirect(seek);
        const skip = Math.abs(time - previousTime) >= LARGE_SKIP_SECONDS;
        previousTime = time;
        const execute = () => {
            void seekPodcast(podcast, seek).catch(() =>
                reportSeekFailure(signal),
            );
        };
        if (skip) execute();
        else schedule(signal, SCRUB_DELAY_MS, execute);
    });
    return () => {
        unsubscribe();
        active?.controller.abort();
        refs.isSeekingRef.current = false;
    };
}

/** Retire seek work before the new selection reaches the engine's load effect. */
export function usePodcastSeeking({
    refs,
    playbackType,
    mediaId,
    setIsPlaying,
}: UsePodcastSeekingOptions): void {
    const publish = useRef(setIsPlaying);
    useLayoutEffect(() => {
        publish.current = setIsPlaying;
    }, [setIsPlaying]);
    const {
        isSeekingRef,
        seekReloadListenerRef,
        seekReloadInProgressRef,
        lastPlayingStateRef,
    } = refs;
    useLayoutEffect(() => {
        if (!mediaId || !playbackType) return;
        return watchSeeks(
            {
                isSeekingRef,
                seekReloadListenerRef,
                seekReloadInProgressRef,
                lastPlayingStateRef,
            },
            playbackType === "podcast" ? mediaId : null,
            () => publish.current(true),
        );
    }, [
        mediaId,
        playbackType,
        isSeekingRef,
        seekReloadListenerRef,
        seekReloadInProgressRef,
        lastPlayingStateRef,
    ]);
}
