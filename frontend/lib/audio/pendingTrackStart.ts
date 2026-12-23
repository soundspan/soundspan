/** One selection of a queue entry. The same track can appear in several entries. */
export interface QueueOccurrence {
    queue: readonly unknown[];
    index: number;
    trackId: string | null | undefined;
}

let pending: { occurrence: QueueOccurrence; seconds: number } | null = null;

/** The only place that decides whether two selections are the same one. */
function isSameOccurrence(left: QueueOccurrence, right: QueueOccurrence) {
    return (
        left.trackId === right.trackId &&
        left.queue === right.queue &&
        left.index === right.index
    );
}

/** Start one queue occurrence at a saved position. It stays pending until the engine has loaded it. */
export function setPendingTrackStart(
    occurrence: QueueOccurrence,
    seconds: number,
): void {
    pending = { occurrence, seconds };
}

/** Forget a start that no load will use. */
export function discardPendingTrackStart(): void {
    pending = null;
}

/**
 * Return where the live selection must start, or null when nothing is pending.
 * Another track discards the start. Another occurrence of the same track
 * starts at zero, because its load can already be moving to the old position.
 */
export function readPendingTrackStart(live: QueueOccurrence): number | null {
    if (!pending) return null;
    if (pending.occurrence.trackId !== live.trackId) {
        pending = null;
        return null;
    }
    if (!isSameOccurrence(pending.occurrence, live))
        pending = { occurrence: live, seconds: 0 };
    return pending.seconds;
}

/** Read the start once the engine has loaded the track, then forget it. */
export function settlePendingTrackStart(live: QueueOccurrence): number | null {
    const seconds = readPendingTrackStart(live);
    pending = null;
    return seconds;
}
