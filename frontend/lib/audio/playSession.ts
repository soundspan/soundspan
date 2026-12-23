/**
 * Pure policy for one heard play of one track.
 *
 * A session starts when the engine position advances, which proves that audio
 * is playing and not buffering. Pauses, seeks, stalls and source reloads keep
 * the session. Reaching the end finishes it, and playing again from the
 * beginning starts the next one.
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

/** The queue entry that is selected for playback. */
export interface PlayOccurrence {
    trackId: string;
    queue: readonly unknown[];
    index: number;
}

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
    | { type: "ended" };

export interface PlaySessionStep {
    state: PlaySessionState;
    action: "start" | "complete" | null;
}

/** State before any audio of an occurrence was heard. */
export const NEW_PLAY_SESSION: PlaySessionState = {
    started: false,
    completed: false,
    ended: false,
    heardSec: 0,
    last: null,
};

/**
 * Tells whether a selection change leaves the same occurrence playing. In an
 * unchanged queue another index is another occurrence, even of the same track.
 * An edited queue moves the playing entry, so its index says nothing.
 */
export function isSameOccurrence(
    previous: PlayOccurrence | null,
    next: PlayOccurrence | null,
): boolean {
    if (!previous || !next) return previous === next;
    if (previous.trackId !== next.trackId) return false;
    return previous.queue !== next.queue || previous.index === next.index;
}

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

function advancePosition(
    previous: PlaySessionState,
    event: Extract<PlaySessionEvent, { type: "position" }>,
): PlaySessionStep {
    const { positionSec, atMs, durationSec } = event;
    const current = previous.ended ? NEW_PLAY_SESSION : previous;
    const gainedSec = heardSince(current.last, positionSec, atMs);
    const state = {
        ...current,
        heardSec: current.heardSec + gainedSec,
        last: { positionSec, atMs },
    };
    if (gainedSec === 0) return { state, action: null };
    if (!state.started) {
        return { state: { ...state, started: true }, action: "start" };
    }
    if (!state.completed && isCompletedListen(state.heardSec, durationSec)) {
        return { state: { ...state, completed: true }, action: "complete" };
    }
    return { state, action: null };
}

/** Applies one engine event and returns what the recorder must do. */
export function advancePlaySession(
    state: PlaySessionState,
    event: PlaySessionEvent,
): PlaySessionStep {
    switch (event.type) {
        case "position":
            return advancePosition(state, event);
        case "paused":
            return { state: { ...state, last: null }, action: null };
        case "seeked": {
            const ended =
                state.ended && event.positionSec <= RESTART_WINDOW_SEC;
            return { state: { ...state, ended, last: null }, action: null };
        }
        case "ended":
            return { state: { ...state, ended: true }, action: null };
    }
}
