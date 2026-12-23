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
    /** The listener decided what happens next. */
    forget: () => void;
}

const hasNext = (player: Player): boolean =>
    resolveQueueAdvance({ ...player, action: "next" }).kind !== "stop";

/**
 * Go on by itself when songs arrive after the last one ended. A pause, a new
 * selection or the end of the station forgets the wait.
 */
export function useNaturalEnd(
    player: Player,
    session: StationSession | null,
    controls: ReturnType<typeof useAudioControls>,
): NaturalEnd {
    const playerRef = useLatestRef(player);
    const controlsRef = useLatestRef(controls);
    const endedOccurrence = useRef<number | null>(null);
    const forget = useCallback(() => {
        endedOccurrence.current = null;
    }, []);
    const mark = useCallback(() => {
        const live = playerRef.current;
        endedOccurrence.current = hasNext(live) ? null : live.playOccurrence;
    }, [playerRef]);

    useEffect(() => {
        if (endedOccurrence.current === null) return;
        if (!session || endedOccurrence.current !== player.playOccurrence) {
            forget();
            return;
        }
        if (!hasNext(player)) return;
        forget();
        controlsRef.current.advanceQueue(null);
    }, [session, player, controlsRef, forget]);

    return useMemo(() => ({ mark, forget }), [mark, forget]);
}
