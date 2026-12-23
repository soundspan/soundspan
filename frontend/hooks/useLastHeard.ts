import { useCallback, useEffect, useRef, useState } from "react";
import {
    fingerprintQueue,
    readHeardAt,
    saveHeardAt,
} from "@/lib/audio/heardRecord";
import { playTracker } from "@/lib/audio/playTrackerRuntime";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import type { PlaybackStorageKeys } from "@/lib/playbackStorage";
import type { QueueItem } from "@/lib/queue-item";

/** Time between stored copies while playing. A pause or page exit stores at once. */
const SAVE_INTERVAL_MS = 5000;

/** Editing a queue keeps some of its entries. Replacing it brings others. */
function isEditedQueue(
    previous: readonly QueueItem[],
    next: readonly QueueItem[],
) {
    const entries = new Set(previous);
    return next.some((entry) => entries.has(entry));
}

/** Own the heard time of the queue in this tab and its stored copy. */
function useHeardTime(keys: PlaybackStorageKeys, queue: readonly QueueItem[]) {
    const [loaded] = useState(() => {
        const fingerprint = fingerprintQueue(queue);
        return { fingerprint, heardAtMs: readHeardAt(keys, fingerprint) };
    });
    const heardAtRef = useRef(loaded.heardAtMs);
    const fingerprint = useRef(loaded.fingerprint);
    const knownQueue = useRef(queue);

    const save = useCallback(() => {
        if (heardAtRef.current !== null)
            saveHeardAt(keys, fingerprint.current, heardAtRef.current);
    }, [keys]);

    useEffect(() => {
        if (knownQueue.current === queue) return;
        if (!isEditedQueue(knownQueue.current, queue))
            heardAtRef.current = null;
        knownQueue.current = queue;
        fingerprint.current = fingerprintQueue(queue);
        save();
    }, [queue, save]);

    return { heardAtRef, save };
}

/**
 * Remember when this listener last heard the current queue in this browser. A
 * reload keeps the time together with its queue. Queues that came from the
 * server and queues a group plays do not count.
 */
export function useLastHeard(
    keys: PlaybackStorageKeys,
    queue: readonly QueueItem[],
    isPlaying: boolean,
) {
    const { heardAtRef, save } = useHeardTime(keys, queue);
    const playing = useRef(isPlaying);
    const savedAtMs = useRef(0);
    /** Whether this stretch of playback was heard. A browser can block it. */
    const progressed = useRef(false);

    useEffect(() => {
        playing.current = isPlaying;
        progressed.current = false;
        if (!isPlaying) return;
        const endPlayback = () => {
            // Browsers freeze progress on a locked screen, so the pause ends it.
            if (progressed.current && heardAtRef.current !== null)
                heardAtRef.current = Date.now();
            save();
        };
        window.addEventListener("pagehide", endPlayback);
        return () => {
            window.removeEventListener("pagehide", endPlayback);
            endPlayback();
        };
    }, [isPlaying, heardAtRef, save]);

    // The play tracker decides what was heard. Pressing play proves no sound.
    useEffect(
        () =>
            playTracker.onHeard((atMs) => {
                if (isListenTogetherActiveOrPending()) return;
                heardAtRef.current = atMs;
                progressed.current = true;
                if (atMs - savedAtMs.current < SAVE_INTERVAL_MS) return;
                savedAtMs.current = atMs;
                save();
            }),
        [heardAtRef, save],
    );

    /** Whole seconds, or undefined when the queue was not heard here. */
    return useCallback(() => {
        if (heardAtRef.current === null) return undefined;
        if (playing.current && progressed.current) return 0;
        return Math.max(
            0,
            Math.floor((Date.now() - heardAtRef.current) / 1000),
        );
    }, [heardAtRef]);
}
