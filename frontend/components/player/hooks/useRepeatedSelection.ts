import { useCallback, useRef, type RefObject } from "react";
import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import {
    readPendingTrackStart,
    setPendingTrackStart,
    settlePendingTrackStart,
    type QueueOccurrence,
} from "@/lib/audio/pendingTrackStart";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";

type SelectionRefs = Pick<
    PlaybackOrchestratorRefs,
    | "isLoadingRef"
    | "lastTrackIdRef"
    | "lastHandledTrackEndRef"
    | "trackEndWatchdogRef"
>;

/** Whether the listener selected another entry of the song that was selected. */
function isRepeatedSelection(
    previous: QueueOccurrence | null,
    live: QueueOccurrence,
): boolean {
    return (
        Boolean(live.trackId) &&
        previous?.trackId === live.trackId &&
        previous?.playOccurrence !== live.playOccurrence
    );
}

/**
 * The engine keeps its source when the selected song stays the same. Returns an
 * action for the load effect that moves such a source to where the selection
 * must start: a continued position, or zero for another entry of the same song.
 */
export function useRepeatedSelection(
    refs: SelectionRefs,
    liveOccurrenceRef: RefObject<QueueOccurrence>,
): (mediaId: string | null) => void {
    const previousRef = useRef<QueueOccurrence | null>(null);
    const {
        isLoadingRef,
        lastTrackIdRef,
        lastHandledTrackEndRef,
        trackEndWatchdogRef,
    } = refs;
    return useCallback(
        (mediaId) => {
            const live = liveOccurrenceRef.current;
            const isRepeated = isRepeatedSelection(previousRef.current, live);
            previousRef.current = live;
            if (isRepeated) {
                // The new entry has its own end, on the same load.
                trackEndWatchdogRef.current?.clear();
                lastHandledTrackEndRef.current = {
                    trackId: null,
                    loadId: -1,
                    handledAtMs: 0,
                };
                // A group sends its own position with each move.
                if (
                    readPendingTrackStart(live) === null &&
                    !isListenTogetherActiveOrPending()
                )
                    setPendingTrackStart(live, 0);
            }
            const isLoaded =
                !isLoadingRef.current &&
                lastTrackIdRef.current !== null &&
                lastTrackIdRef.current === mediaId;
            // A running load reads the start itself.
            if (!isLoaded) return;
            const start = settlePendingTrackStart(live);
            if (start !== null) audioEngine.seek(start);
        },
        [
            liveOccurrenceRef,
            isLoadingRef,
            lastTrackIdRef,
            lastHandledTrackEndRef,
            trackEndWatchdogRef,
        ],
    );
}
