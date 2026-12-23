import type { AddToPlaylistRef } from "../trackRef";
import type { PlayRecorder } from "./playRecorder";
import {
    advancePlaySession,
    isSameOccurrence,
    NEW_PLAY_SESSION,
    type PlayOccurrence,
    type PlaySessionEvent,
} from "./playSession";

/** The selected occurrence and how to report a play of it. */
export interface PlaySelection extends PlayOccurrence {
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
            if (!isSameOccurrence(selection, next)) {
                state = NEW_PLAY_SESSION;
                complete = null;
            }
            selection = next;
        },
        observe(event) {
            if (!selection) return;
            const step = advancePlaySession(state, event);
            state = step.state;
            if (step.action === "start") {
                complete = recorder.begin(selection.track);
            }
            if (step.action === "complete") complete?.();
        },
    };
}
