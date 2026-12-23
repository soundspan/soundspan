import { useCallback, useEffect, useRef, useState } from "react";
import {
    fingerprintQueue,
    readHeardAt,
    saveHeardAt,
} from "@/lib/audio/heardRecord";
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
    /** A browser can block playback, so play alone proves no sound. */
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

    const noteProgress = useCallback(() => {
        const now = Date.now();
        const isRecent =
            heardAtRef.current !== null && now - heardAtRef.current < 1000;
        if (!playing.current || isRecent || isListenTogetherActiveOrPending())
            return;
        heardAtRef.current = now;
        progressed.current = true;
        if (now - savedAtMs.current < SAVE_INTERVAL_MS) return;
        savedAtMs.current = now;
        save();
    }, [heardAtRef, save]);

    /** Whole seconds, or undefined when the queue was not played here. */
    const secondsSinceHeard = useCallback(() => {
        if (playing.current) return 0;
        if (heardAtRef.current === null) return undefined;
        return Math.max(
            0,
            Math.floor((Date.now() - heardAtRef.current) / 1000),
        );
    }, [heardAtRef]);

    return { noteProgress, secondsSinceHeard };
}
