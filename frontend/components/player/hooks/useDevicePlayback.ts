import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { playbackStateMachine } from "@/lib/audio";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { AudioEngineErrorPayload } from "@/lib/audio-engine/types";
import type { ResolveQueueAdvanceInput } from "@/lib/audio/queue-advance-policy";
import type { Podcast, Track } from "@/lib/audio-state-context";
import { isServerUnreachable } from "@/lib/deviceLibrary/connection";
import { findNextAvailableIndex } from "@/lib/deviceLibrary/offlineQueue";
import { deviceFileUrls } from "@/lib/deviceLibrary/runtime";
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
    currentPodcast: Podcast | null;
    isPlaying: boolean;
    setCurrentTrack: (track: Track | null) => void;
    setIsPlaying: (isPlaying: boolean) => void;
    setIsBuffering: (isBuffering: boolean) => void;
    playQueueIndex: (index: number) => void;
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
    const { currentTrack, currentPodcast, playQueueIndex } = options;
    const title = currentTrack?.title ?? currentPodcast?.title;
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
    { refs, currentTrack, setCurrentTrack }: UseDevicePlaybackOptions,
    wantsPlayback: boolean,
): void {
    if (!currentTrack) return;
    refs.isLoadingRef.current = false;
    refs.lastTrackIdRef.current = null;
    // Resume at the saved position instead of the beginning.
    refs.hasSeenTrackLoadRef.current = false;
    if (wantsPlayback) refs.advancePlayIntentAtMsRef.current = Date.now();
    setCurrentTrack({ ...currentTrack });
}

/**
 * Plays saved copies and keeps the queue moving without a server. A track
 * that is not on this device never reaches the network retries.
 */
export function useDevicePlayback(options: UseDevicePlaybackOptions) {
    const latest = useRef(options);
    const waitingTrackIdRef = useRef<string | null>(null);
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
            waitingTrackIdRef.current = null;
            deviceFileUrls.hold("current", trackId);
            const startFromServer = () => {
                if (!isServerUnreachable()) return start();
                waitingTrackIdRef.current = trackId;
                skipUnavailable(
                    latest.current,
                    hasPlayIntent || refs.lastPlayingStateRef.current,
                );
            };
            const lookup = trackId ? deviceFileUrls.lookup(trackId) : null;
            if (lookup?.status === "ready") return start();
            if (!trackId || lookup?.status !== "pending") {
                return startFromServer();
            }
            void prepareWithDeadline(trackId).then(() => {
                if (refs.loadIdRef.current !== loadId) return;
                const isReady =
                    deviceFileUrls.lookup(trackId).status === "ready";
                if (isReady) start();
                else startFromServer();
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
        const { currentTrack } = latest.current;
        const isWaiting =
            waitingTrackIdRef.current !== null &&
            waitingTrackIdRef.current === currentTrack?.id;
        if (isPlaying && isWaiting) reloadSelection(latest.current, true);
    }, [isPlaying]);

    return { startWhenAvailable, recoverFailedSource };
}
