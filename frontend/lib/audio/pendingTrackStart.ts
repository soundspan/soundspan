/** Player parts that each read a pending start once. */
type StartReader = "engine" | "clock";

interface QueueOccurrence {
    queue: readonly unknown[];
    index: number;
    trackId: string | null | undefined;
}

interface PendingStart extends QueueOccurrence {
    seconds: number;
    readers: Set<StartReader>;
}

let pending: PendingStart | null = null;

/** Start one queue occurrence at a saved position the next time it loads. */
export function setPendingTrackStart(
    occurrence: QueueOccurrence,
    seconds: number,
): void {
    pending = {
        ...occurrence,
        seconds,
        readers: new Set(["engine", "clock"]),
    };
}

/** Forget a start that no load will use. */
export function discardPendingTrackStart(): void {
    pending = null;
}

/** Read the start once per reader. Selecting any other occurrence discards it. */
export function claimPendingTrackStart(
    reader: StartReader,
    { queue, index, trackId }: QueueOccurrence,
): number | null {
    if (!pending) return null;
    if (
        pending.queue !== queue ||
        pending.index !== index ||
        pending.trackId !== trackId
    ) {
        pending = null;
        return null;
    }
    const { seconds, readers } = pending;
    if (!readers.delete(reader)) return null;
    if (readers.size === 0) pending = null;
    return seconds;
}

/** Read a start set while its track was already loading. The clock was moved by the seek. */
export function claimLoadingTrackStart(
    trackId: string | null | undefined,
): number | null {
    if (!pending?.readers.has("engine") || pending.trackId !== trackId)
        return null;
    const { seconds } = pending;
    pending = null;
    return seconds;
}
