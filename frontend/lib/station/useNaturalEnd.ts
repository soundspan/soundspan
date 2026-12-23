"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import { resolveQueueAdvance } from "@/lib/audio/queue-advance-policy";
import type { useAudioControls } from "@/lib/audio-controls-context";
import type { useAudioState } from "@/lib/audio-state-context";
import type { StationSession } from "./stationSession";

type Player = ReturnType<typeof useAudioState>;

/** Remembers that the music ended while the station had nothing to play. */
export interface NaturalEnd {
    /** The current song ended by itself. */
    mark: () => void;
    /** A refill put songs behind the current one. */
    supply: () => void;
    /** The listener decided what happens next. */
    forget: () => void;
}

const hasNext = (player: Player): boolean =>
    resolveQueueAdvance({ ...player, action: "next" }).kind !== "stop";

/**
 * Go on by itself when a refill arrives after the last song ended. A pause, a
 * new selection or the end of the station forgets the wait. Shuffle and repeat
 * can also open a next song, but they never start it.
 */
export function useNaturalEnd(
    player: Player,
    session: StationSession | null,
    controls: ReturnType<typeof useAudioControls>,
): NaturalEnd {
    const playerRef = useLatestRef(player);
    const controlsRef = useLatestRef(controls);
    const endedOccurrence = useRef<number | null>(null);
    // The occurrence that was playing when a refill brought songs. It stays
    // set until those songs are in the queue, whichever event came first.
    const suppliedOccurrence = useRef<number | null>(null);
    const forget = useCallback(() => {
        endedOccurrence.current = null;
    }, []);
    const mark = useCallback(() => {
        const live = playerRef.current;
        endedOccurrence.current = hasNext(live) ? null : live.playOccurrence;
    }, [playerRef]);
    const supply = useCallback(() => {
        suppliedOccurrence.current = playerRef.current.playOccurrence;
    }, [playerRef]);

    useEffect(() => {
        const isSupplied = suppliedOccurrence.current === player.playOccurrence;
        const canGoOn = isSupplied && hasNext(player);
        if (canGoOn) suppliedOccurrence.current = null;
        if (endedOccurrence.current === null) return;
        if (!session || endedOccurrence.current !== player.playOccurrence) {
            forget();
            return;
        }
        if (!canGoOn) return;
        forget();
        controlsRef.current.advanceQueue(null);
    }, [session, player, controlsRef, forget]);

    return useMemo(() => ({ mark, supply, forget }), [mark, supply, forget]);
}
