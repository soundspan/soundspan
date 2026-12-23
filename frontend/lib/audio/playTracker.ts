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
}

/** Turns player events into recorded plays. */
export interface PlayTracker {
    /** Follows the player's selection. Null means that no music is selected. */
    select(selection: PlaySelection | null): void;
    observe(event: PlaySessionEvent): void;
}

/** Creates the tracker that owns the play session of one player. */
export function createPlayTracker(recorder: PlayRecorder): PlayTracker {
    let selection: PlaySelection | null = null;
    let state = NEW_PLAY_SESSION;
    let complete: (() => void) | null = null;

    return {
        select(next) {
            const isSameOccurrence =
                selection?.trackId === next?.trackId &&
                selection?.occurrence === next?.occurrence;
            if (!isSameOccurrence) {
                state = NEW_PLAY_SESSION;
                complete = null;
            }
            selection = next;
        },
        observe(event) {
            if (!selection) return;
            const step = advancePlaySession(state, event);
            state = step.state;
            const isStart = step.actions.includes("start");
            const isComplete = step.actions.includes("complete");
            if (isStart && state.startedAtMs !== null) {
                const startedAt = new Date(state.startedAtMs);
                if (isComplete) {
                    recorder.recordFinished(selection.track, startedAt);
                } else complete = recorder.begin(selection.track, startedAt);
            } else if (isComplete) complete?.();
        },
    };
}
