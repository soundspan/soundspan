/** One selection of a queue entry. Queue edits keep it, and every new selection changes it. */
export interface QueueOccurrence {
    trackId: string | null | undefined;
    playOccurrence: number;
}

let pending: { occurrence: QueueOccurrence; seconds: number } | null = null;

function isSameOccurrence(left: QueueOccurrence, right: QueueOccurrence) {
    return (
        left.trackId === right.trackId &&
        left.playOccurrence === right.playOccurrence
    );
}

/** Start one queue occurrence at a saved position. It stays pending until the engine has loaded it. */
export function setPendingTrackStart(
    occurrence: QueueOccurrence,
    seconds: number,
): void {
    pending = { occurrence, seconds };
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

/** Forget the start when its player goes away. The next account starts clean. */
export function clearPendingTrackStart(): void {
    pending = null;
}
