/**
 * Pure policy for one heard play of one track.
 *
 * A session starts when the engine position advances, which proves that audio
 * is playing and not buffering. Pauses, seeks, stalls and source reloads keep
 * the session. Reaching the end finishes it, and playing again from the
 * beginning starts the next one. The end also counts as a position, because
 * browsers freeze progress timers while the screen is locked.
 *
 * Completion follows the Last.fm rule for scrobbles: the track is longer than
 * 30 seconds and was heard for half its duration or 4 minutes, whichever is
 * earlier. See https://www.last.fm/api/scrobbling
 */

const MIN_TRACK_SEC = 30;
const MAX_REQUIRED_SEC = 4 * 60;
/** Clock and timer jitter allowed between a position and the wall clock. */
const TICK_TOLERANCE_SEC = 1;
/** A seek this close to zero after the end is a restart, not a rewind. */
const RESTART_WINDOW_SEC = 5;

/** Progress of the session for the current occurrence. */
export interface PlaySessionState {
    started: boolean;
    completed: boolean;
    ended: boolean;
    heardSec: number;
    last: { positionSec: number; atMs: number } | null;
}

export type PlaySessionEvent =
    | {
          type: "position";
          positionSec: number;
          atMs: number;
          durationSec: number | null;
      }
    | { type: "paused" }
    | { type: "seeked"; positionSec: number }
    | { type: "ended"; atMs: number; durationSec: number | null };

export interface PlaySessionStep {
    state: PlaySessionState;
    /** Reports to send, in order. One late event can start and complete. */
    actions: ReadonlyArray<"start" | "complete">;
}

/** State before any audio of an occurrence was heard. */
export const NEW_PLAY_SESSION: PlaySessionState = {
    started: false,
    completed: false,
    ended: false,
    heardSec: 0,
    last: null,
};

/** Applies the Last.fm rule. An unknown duration needs the full 4 minutes. */
export function isCompletedListen(
    heardSec: number,
    durationSec: number | null,
): boolean {
    if (durationSec === null) return heardSec >= MAX_REQUIRED_SEC;
    if (durationSec <= MIN_TRACK_SEC) return false;
    return heardSec >= Math.min(durationSec / 2, MAX_REQUIRED_SEC);
}

/** Position gained by playback. A jump beyond the elapsed time is not heard. */
function heardSince(
    last: PlaySessionState["last"],
    positionSec: number,
    atMs: number,
): number {
    if (!last) return 0;
    const gainedSec = positionSec - last.positionSec;
    const elapsedSec = (atMs - last.atMs) / 1000;
    return gainedSec > 0 && gainedSec <= elapsedSec + TICK_TOLERANCE_SEC
        ? gainedSec
        : 0;
}

/** Credits playback from the last trusted position up to this one. */
function creditPosition(
    current: PlaySessionState,
    positionSec: number,
    { atMs, durationSec }: { atMs: number; durationSec: number | null },
): PlaySessionStep {
    const gainedSec = heardSince(current.last, positionSec, atMs);
    const heardSec = current.heardSec + gainedSec;
    const started = current.started || gainedSec > 0;
    const completed =
        current.completed ||
        (gainedSec > 0 && isCompletedListen(heardSec, durationSec));
    const actions: Array<"start" | "complete"> = [];
    if (started && !current.started) actions.push("start");
    if (completed && !current.completed) actions.push("complete");
    return {
        state: {
            ...current,
            started,
            completed,
            heardSec,
            last: { positionSec, atMs },
        },
        actions,
    };
}

function finishSession(
    state: PlaySessionState,
    event: Extract<PlaySessionEvent, { type: "ended" }>,
): PlaySessionStep {
    const credited =
        event.durationSec === null
            ? { state, actions: [] }
            : creditPosition(state, event.durationSec, event);
    return {
        ...credited,
        state: { ...credited.state, ended: true, last: null },
    };
}

/** Applies one engine event and returns what the recorder must do. */
export function advancePlaySession(
    state: PlaySessionState,
    event: PlaySessionEvent,
): PlaySessionStep {
    switch (event.type) {
        case "position":
            return creditPosition(
                state.ended ? NEW_PLAY_SESSION : state,
                event.positionSec,
                event,
            );
        case "paused":
            return { state: { ...state, last: null }, actions: [] };
        case "seeked": {
            const ended =
                state.ended && event.positionSec <= RESTART_WINDOW_SEC;
            return { state: { ...state, ended, last: null }, actions: [] };
        }
        case "ended":
            return finishSession(state, event);
    }
}
