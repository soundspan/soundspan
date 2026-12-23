import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { playbackStateMachine } from "@/lib/audio";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { AudioEngineErrorPayload } from "@/lib/audio-engine/types";
import type { ResolveQueueAdvanceInput } from "@/lib/audio/queue-advance-policy";
import type { Audiobook, Podcast, Track } from "@/lib/audio-state-context";
import { isServerUnreachable } from "@/lib/deviceLibrary/connection";
import { findNextAvailableIndex } from "@/lib/deviceLibrary/offlineQueue";
import { deviceFileUrls, waitForFirstIndex } from "@/lib/deviceLibrary/runtime";
import { isEpisodeQueueItem, type QueueItem } from "@/lib/queue-item";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";

/** A stuck storage read must not keep the player waiting. */
const PREPARE_TIMEOUT_MS = 5_000;

interface UseDevicePlaybackOptions extends Omit<
    ResolveQueueAdvanceInput,
    "action"
> {
    refs: PlaybackOrchestratorRefs;
    queue: readonly QueueItem[];
    playbackType: "track" | "audiobook" | "podcast" | null;
    currentTrack: Track | null;
    currentAudiobook: Audiobook | null;
    currentPodcast: Podcast | null;
    isPlaying: boolean;
    setCurrentTrack: (track: Track | null) => void;
    setCurrentAudiobook: (audiobook: Audiobook | null) => void;
    setCurrentPodcast: (podcast: Podcast | null) => void;
    setIsPlaying: (isPlaying: boolean) => void;
    setIsBuffering: (isBuffering: boolean) => void;
    playQueueIndex: (index: number) => void;
}

/** Names the selection. A track and a book can have the same id. */
function selectionKey({
    playbackType,
    currentTrack,
    currentAudiobook,
    currentPodcast,
}: UseDevicePlaybackOptions): string | null {
    if (!playbackType) return null;
    const media = {
        track: currentTrack,
        audiobook: currentAudiobook,
        podcast: currentPodcast,
    }[playbackType];
    return media ? `${playbackType}:${media.id}` : null;
}

function hasSavedCopy(trackId: string): boolean {
    return deviceFileUrls.lookup(trackId).status !== "none";
}

function findNextSaved(options: UseDevicePlaybackOptions): number | null {
    return findNextAvailableIndex(options, (index) => {
        const item = options.queue[index];
        return !isEpisodeQueueItem(item) && hasSavedCopy(item.id);
    });
}

async function prepareWithDeadline(trackId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PREPARE_TIMEOUT_MS);
    });
    await Promise.race([deviceFileUrls.prepare(trackId), deadline]);
    clearTimeout(timer);
}

/** Leaves the selection in place, so that Play can try it again. */
function holdSelection({
    refs,
    setIsPlaying,
    setIsBuffering,
}: UseDevicePlaybackOptions): void {
    // The load stays open. Otherwise Play would restart the previous source.
    refs.isLoadingRef.current = true;
    playbackStateMachine.forceTransition("READY");
    audioEngine.pause();
    setIsPlaying(false);
    setIsBuffering(false);
}

/** Skips a selection that needs the server, or waits when nothing is saved. */
function skipUnavailable(
    options: UseDevicePlaybackOptions,
    wantsPlayback: boolean,
): void {
    const { currentTrack, currentAudiobook, currentPodcast, playQueueIndex } =
        options;
    const title =
        currentTrack?.title ?? currentPodcast?.title ?? currentAudiobook?.title;
    const name = title ? `"${title}"` : "This title";
    const nextIndex = wantsPlayback ? findNextSaved(options) : null;
    if (nextIndex === null) {
        holdSelection(options);
        if (wantsPlayback) {
            toast.error(`${name} is not on this device. Connect to play it.`);
        }
        return;
    }
    toast.info(`${name} is not on this device. Skipped.`);
    playQueueIndex(nextIndex);
}

/** Starts the current selection again as a new load. */
function reloadSelection(
    options: UseDevicePlaybackOptions,
    wantsPlayback: boolean,
): void {
    const { refs, playbackType } = options;
    const { currentTrack, currentAudiobook, currentPodcast } = options;
    if (selectionKey(options) === null) return;
    refs.isLoadingRef.current = false;
    refs.lastTrackIdRef.current = null;
    // Resume at the saved position instead of the beginning.
    refs.hasSeenTrackLoadRef.current = false;
    if (wantsPlayback) refs.advancePlayIntentAtMsRef.current = Date.now();
    // A copy is a new selection for the load effect.
    if (playbackType === "track" && currentTrack) {
        options.setCurrentTrack({ ...currentTrack });
    } else if (playbackType === "audiobook" && currentAudiobook) {
        options.setCurrentAudiobook({ ...currentAudiobook });
    } else if (playbackType === "podcast" && currentPodcast) {
        options.setCurrentPodcast({ ...currentPodcast });
    }
}

/**
 * Plays saved copies and keeps the queue moving without a server. A track
 * that is not on this device never reaches the network retries.
 */
export function useDevicePlayback(options: UseDevicePlaybackOptions) {
    const latest = useRef(options);
    const waitingRef = useRef<string | null>(null);
    const { refs, isPlaying } = options;
    useLayoutEffect(() => {
        latest.current = options;
    });

    /** Runs `start` when the selection has a source. Skips it otherwise. */
    const startWhenAvailable = useCallback(
        (start: () => void, hasPlayIntent: boolean) => {
            const { playbackType, currentTrack } = latest.current;
            const trackId =
                playbackType === "track" ? (currentTrack?.id ?? null) : null;
            const loadId = refs.loadIdRef.current;
            waitingRef.current = null;
            deviceFileUrls.hold("current", trackId);
            const startFromServer = () => {
                if (!isServerUnreachable()) return start();
                waitingRef.current = selectionKey(latest.current);
                skipUnavailable(
                    latest.current,
                    hasPlayIntent || refs.lastPlayingStateRef.current,
                );
            };
            if (!trackId) return startFromServer();
            const isStale = () => refs.loadIdRef.current !== loadId;
            const startFromBestSource = () => {
                const { status } = deviceFileUrls.lookup(trackId);
                if (status === "ready") return start();
                if (status === "none") return startFromServer();
                void prepareWithDeadline(trackId).then(() => {
                    if (isStale()) return;
                    const isReady =
                        deviceFileUrls.lookup(trackId).status === "ready";
                    if (isReady) start();
                    else startFromServer();
                });
            };
            const opening = waitForFirstIndex();
            if (!opening) return startFromBestSource();
            void opening.then(() => {
                if (!isStale()) startFromBestSource();
            });
        },
        [refs],
    );

    /**
     * Handles a failed source that a retry cannot repair: a broken copy, or a
     * stream without a server. Returns false for every other failure.
     */
    const recoverFailedSource = useCallback(
        (failure: AudioEngineErrorPayload): boolean => {
            const { playbackType, currentTrack } = latest.current;
            // The browser refused to start, and the source itself is fine.
            const isBlockedPlay =
                failure.code === "NotAllowedError" ||
                failure.recoverable === true;
            if (isBlockedPlay || playbackType !== "track" || !currentTrack) {
                return false;
            }
            const wasCopy = deviceFileUrls.reject(currentTrack.id);
            if (!wasCopy && !isServerUnreachable()) return false;
            reloadSelection(
                latest.current,
                refs.lastPlayingStateRef.current ||
                    refs.desiredLoadPlayRef.current?.shouldPlay === true,
            );
            return true;
        },
        [refs],
    );

    // Play on a waiting selection checks again whether it has a source.
    useEffect(() => {
        const isWaiting =
            waitingRef.current !== null &&
            waitingRef.current === selectionKey(latest.current);
        if (isPlaying && isWaiting) reloadSelection(latest.current, true);
    }, [isPlaying]);

    return { startWhenAvailable, recoverFailedSource };
}
