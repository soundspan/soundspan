import { useCallback, useEffect, useRef } from "react";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";

/** Editing a queue keeps some of its entries. Replacing it brings others. */
function isEditedQueue(previous: readonly unknown[], next: readonly unknown[]) {
    const entries = new Set(previous);
    return next.some((entry) => entries.has(entry));
}

/**
 * Remember when this tab last played its current queue for this listener.
 * Restored queues, and queues a group plays, do not count.
 */
export function useLastHeard(queue: readonly unknown[], isPlaying: boolean) {
    const heardAtMs = useRef<number | null>(null);
    const playing = useRef(isPlaying);
    const knownQueue = useRef(queue);

    useEffect(() => {
        if (!isEditedQueue(knownQueue.current, queue)) heardAtMs.current = null;
        knownQueue.current = queue;
    }, [queue]);

    useEffect(() => {
        playing.current = isPlaying;
        if (!isPlaying) return;
        return () => {
            // Browsers freeze progress on a locked screen, so the pause ends it.
            if (heardAtMs.current !== null) heardAtMs.current = Date.now();
        };
    }, [isPlaying]);

    const noteProgress = useCallback(() => {
        const now = Date.now();
        const isRecent =
            heardAtMs.current !== null && now - heardAtMs.current < 1000;
        if (!playing.current || isRecent || isListenTogetherActiveOrPending())
            return;
        heardAtMs.current = now;
    }, []);

    /** Whole seconds, or undefined when this tab has not played the queue. */
    const secondsSinceHeard = useCallback(() => {
        if (playing.current) return 0;
        if (heardAtMs.current === null) return undefined;
        return Math.max(0, Math.floor((Date.now() - heardAtMs.current) / 1000));
    }, []);

    return { noteProgress, secondsSinceHeard };
}
