/**
 * Pure policy for one heard play of one track.
 *
 * The trusted position is the last engine position that belongs to audible
 * playback, with its wall time. Later positions credit heard time against it,
 * but never more than the time that elapsed. Browsers freeze progress timers
 * while the screen is locked, so playback starts and seeks set the trusted
 * position, and everything that leaves it is credited first.
 *
 * A session starts when the position advances, which proves that audio is
 * playing and not buffering. Pauses, seeks, stalls and source reloads keep the
 * session. Reaching the end finishes it, and playing again from the beginning
 * starts the next one.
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
    /** When the audio that started the session began to play. */
    startedAtMs: number | null;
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
    | {
          /** The engine stops at, or is about to leave, the trusted position. */
          type: "left";
          /** Null when the engine position belongs to another source. */
          positionSec: number | null;
          atMs: number;
          durationSec: number | null;
      }
    | { type: "seeked"; positionSec: number; atMs: number; isPlaying: boolean }
    | { type: "ended"; atMs: number; durationSec: number | null };

export interface PlaySessionStep {
    state: PlaySessionState;
    /** Reports to send, in order. One late event can start and complete. */
    actions: ReadonlyArray<"start" | "complete">;
}

/** State before any audio of an occurrence was heard. */
export const NEW_PLAY_SESSION: PlaySessionState = {
    started: false,
    startedAtMs: null,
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

/**
 * Credits playback from the last trusted position up to this one. The Web
 * Audio clock runs on past the end of the song when the end timer is late, so
 * positions stop at the duration.
 */
function creditPosition(
    current: PlaySessionState,
    reportedSec: number,
    { atMs, durationSec }: { atMs: number; durationSec: number | null },
): PlaySessionStep {
    const positionSec = Math.min(reportedSec, durationSec ?? reportedSec);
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
            startedAtMs: current.started
                ? current.startedAtMs
                : (current.last?.atMs ?? null),
            completed,
            heardSec,
            last: { positionSec, atMs },
        },
        actions,
    };
}

/** Credits playback up to the position where it stopped, if that is known. */
function creditStop(
    state: PlaySessionState,
    positionSec: number | null,
    timing: { atMs: number; durationSec: number | null },
): PlaySessionStep {
    return positionSec === null
        ? { state, actions: [] }
        : creditPosition(state, positionSec, timing);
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
        case "left": {
            const step = creditStop(state, event.positionSec, event);
            return { ...step, state: { ...step.state, last: null } };
        }
        case "seeked": {
            const ended =
                state.ended && event.positionSec <= RESTART_WINDOW_SEC;
            // Playback continues from the target even if no progress follows.
            const last = event.isPlaying
                ? { positionSec: event.positionSec, atMs: event.atMs }
                : null;
            return { state: { ...state, ended, last }, actions: [] };
        }
        case "ended": {
            const step = creditStop(state, event.durationSec, event);
            const finished = { ...step.state, ended: true, last: null };
            return { ...step, state: finished };
        }
    }
}
