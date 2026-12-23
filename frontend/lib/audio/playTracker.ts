import type { AddToPlaylistRef } from "../trackRef";
import type { PlayRecorder } from "./playRecorder";
import {
    advancePlaySession,
    NEW_PLAY_SESSION,
    type PlaySessionEvent,
} from "./playSession";

/** The selected music and how to report a play of it. */
export interface PlaySelection {
    trackId: string;
    /** Changes when an entry is selected, not when the queue is edited. */
    occurrence: number;
    track: AddToPlaylistRef;
    /** Duration from metadata, for engines that do not know it. */
    durationSec: number | null;
}

/** Turns player events into recorded plays. */
export interface PlayTracker {
    /** The selection that engine positions belong to until the next select. */
    current(): PlaySelection | null;
    /**
     * Follows the player's selection. Null means that no music is selected.
     * A replaced selection is credited with `sampleLeft` first, so call this
     * while the engine still holds the outgoing source.
     */
    select(
        selection: PlaySelection | null,
        sampleLeft: () => PlaySessionEvent,
    ): void;
    observe(event: PlaySessionEvent): void;
    /** Calls the listener each time playback was heard. Returns the unsubscriber. */
    onHeard(listener: (atMs: number) => void): () => void;
}

/** Creates the tracker that owns the play session of one player. */
export function createPlayTracker(recorder: PlayRecorder): PlayTracker {
    let selection: PlaySelection | null = null;
    let state = NEW_PLAY_SESSION;
    let complete: (() => void) | null = null;
    const heardListeners = new Set<(atMs: number) => void>();

    const observe = (event: PlaySessionEvent) => {
        if (!selection) return;
        const step = advancePlaySession(state, event);
        const wasHeard = step.state.heardSec > state.heardSec;
        state = step.state;
        if (wasHeard)
            heardListeners.forEach((listener) => listener(event.atMs));
        const isStart = step.actions.includes("start");
        const isComplete = step.actions.includes("complete");
        if (isStart && state.startedAtMs !== null) {
            const startedAt = new Date(state.startedAtMs);
            if (isComplete) {
                recorder.recordFinished(selection.track, startedAt);
            } else complete = recorder.begin(selection.track, startedAt);
        } else if (isComplete) complete?.();
    };

    return {
        current: () => selection,
        select(next, sampleLeft) {
            const isSameOccurrence =
                selection?.trackId === next?.trackId &&
                selection?.occurrence === next?.occurrence;
            if (!isSameOccurrence) {
                observe(sampleLeft());
                state = NEW_PLAY_SESSION;
                complete = null;
            }
            selection = next;
        },
        observe,
        onHeard(listener) {
            heardListeners.add(listener);
            return () => void heardListeners.delete(listener);
        },
    };
}
