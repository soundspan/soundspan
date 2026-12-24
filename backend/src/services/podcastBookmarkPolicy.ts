/**
 * Decides what a Subsonic bookmark or scrobble request means for saved episode progress.
 * Clients report only positions and deletions, so completion is inferred here.
 */

const MAX_PLAYBACK_SPEED = 3;
const FINISH_MAX_REMAINING_SECONDS = 10 * 60;
const FINISH_REMAINING_FRACTION = 0.16;
const RESTART_GUARD_SECONDS = 120;

/** Progress stored for one listener and episode. */
export interface StoredEpisodeProgress {
    currentTime: number;
    duration: number;
    isFinished: boolean;
    lastPlayedAt: Date;
}

/** Everything a decision may use, read inside the transaction that applies it. */
export interface EpisodeProgressState {
    stored: StoredEpisodeProgress | null;
    /** Episode length from the feed. Zero when the feed does not state one. */
    feedDuration: number;
    now: Date;
}

/** The write that a decision asks for. */
export type EpisodeProgressChange =
    | { kind: "none" }
    | { kind: "clear" }
    | {
          kind: "write";
          currentTime: number;
          duration: number;
          isFinished: boolean;
      };

const NO_CHANGE: EpisodeProgressChange = { kind: "none" };

/** Could a listener move between two positions in this time at the fastest playback speed? */
export function isReachable(
    from: number,
    to: number,
    elapsedSeconds: number,
): boolean {
    // Whole milliseconds keep a rounding error from missing an exact boundary.
    const distance = Math.round((to - from) * 1000);
    const elapsed = Math.round(elapsedSeconds * 1000);
    return elapsed >= 0 && distance <= elapsed * MAX_PLAYBACK_SPEED;
}

/** Position from which an episode counts as finished. Null when the duration is unknown. */
export function finishLine(duration: number): number | null {
    if (!(duration > 0)) return null;
    const remaining = Math.min(
        FINISH_MAX_REMAINING_SECONDS,
        duration * FINISH_REMAINING_FRACTION,
    );
    // Clients send whole milliseconds. A rounding error must not move the line past one.
    return Math.round((duration - remaining) * 1000) / 1000;
}

function knownDuration({ stored, feedDuration }: EpisodeProgressState): number {
    if (stored && stored.duration > 0) return stored.duration;
    return Math.max(0, feedDuration);
}

function secondsSince(stored: StoredEpisodeProgress, now: Date): number {
    return (now.getTime() - stored.lastPlayedAt.getTime()) / 1000;
}

function isReplay(
    stored: StoredEpisodeProgress,
    position: number,
    line: number | null,
    now: Date,
): boolean {
    return (
        position > 0 &&
        (line === null || position < line) &&
        isReachable(0, position, secondsSince(stored, now))
    );
}

/** Some clients start at 0 from a show page. Their first saves must not erase a later position. */
function isRestart(stored: StoredEpisodeProgress, position: number): boolean {
    return (
        stored.currentTime > RESTART_GUARD_SECONDS &&
        position < RESTART_GUARD_SECONDS
    );
}

/** Decide a createBookmark. A late save never reopens a finished episode. */
export function decideBookmarkSave(
    state: EpisodeProgressState,
    position: number,
): EpisodeProgressChange {
    const { stored, now } = state;
    const duration = knownDuration(state);
    if (stored) {
        const ignored = stored.isFinished
            ? !isReplay(stored, position, finishLine(duration), now)
            : isRestart(stored, position);
        if (ignored) return NO_CHANGE;
    }
    return {
        kind: "write",
        currentTime: position,
        duration,
        isFinished: false,
    };
}

/** Decide a deleteBookmark. Clients delete at the end of an episode and to clear a position. */
export function decideBookmarkDelete(
    state: EpisodeProgressState,
): EpisodeProgressChange {
    const { stored, now } = state;
    if (!stored || stored.isFinished) return NO_CHANGE;
    const duration = knownDuration(state);
    const line = finishLine(duration);
    if (line === null)
        return {
            kind: "write",
            currentTime: stored.currentTime,
            duration,
            isFinished: true,
        };
    const finished =
        stored.currentTime >= line ||
        isReachable(stored.currentTime, line, secondsSince(stored, now));
    return finished
        ? { kind: "write", currentTime: duration, duration, isFinished: true }
        : { kind: "clear" };
}

/**
 * Decide a submitted scrobble. Clients also submit halfway or after four minutes,
 * so only a saved position past the finish line completes the episode.
 */
export function decideSubmittedListen(
    state: EpisodeProgressState,
): EpisodeProgressChange {
    const { stored } = state;
    if (!stored || stored.isFinished) return NO_CHANGE;
    const duration = knownDuration(state);
    const line = finishLine(duration);
    return line !== null && stored.currentTime >= line
        ? { kind: "write", currentTime: duration, duration, isFinished: true }
        : NO_CHANGE;
}
