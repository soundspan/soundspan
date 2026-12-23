/** Entries kept before the current one in a saved queue. */
const PREVIOUS_ITEMS = 10;
const MAX_ITEMS = 100;

interface PlayerQueue<T> {
    queue: readonly T[];
    currentIndex: number;
    isShuffle: boolean;
    shuffleIndices: readonly number[];
}

/** Bounded queue around the current entry, with every index relative to it. */
export interface SavedQueueWindow<T> {
    queue: T[];
    currentIndex: number;
    /** Play order of the window. Absent when the player has no complete order. */
    shuffleOrder?: number[];
}

/** Cut the queue to the size the server keeps and rebase the index and shuffle order with it. */
export function buildSavedQueueWindow<T>({
    queue,
    currentIndex,
    isShuffle,
    shuffleIndices,
}: PlayerQueue<T>): SavedQueueWindow<T> {
    const start = Math.max(0, currentIndex - PREVIOUS_ITEMS);
    const items = queue.slice(start, start + MAX_ITEMS);
    const position = { queue: items, currentIndex: currentIndex - start };
    if (!isShuffle || shuffleIndices.length !== queue.length || !items.length)
        return position;
    return {
        ...position,
        shuffleOrder: shuffleIndices
            .filter((index) => index >= start && index < start + items.length)
            .map((index) => index - start),
    };
}
