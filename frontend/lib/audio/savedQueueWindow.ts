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
    /** Present when the full queue mixes tracks and episodes. */
    mixedQueue?: true;
}

function isMixed(queue: readonly { itemType?: string }[]): boolean {
    const isEpisode = (item: { itemType?: string }) =>
        item.itemType === "episode";
    return queue.some(isEpisode) && !queue.every(isEpisode);
}

/** Cut the queue to the size the server keeps and rebase the index and shuffle order with it. */
export function buildSavedQueueWindow<T extends { itemType?: string }>({
    queue,
    currentIndex,
    isShuffle,
    shuffleIndices,
}: PlayerQueue<T>): SavedQueueWindow<T> {
    const start = Math.max(0, currentIndex - PREVIOUS_ITEMS);
    const items = queue.slice(start, start + MAX_ITEMS);
    const saved: SavedQueueWindow<T> = {
        queue: items,
        currentIndex: currentIndex - start,
    };
    // Decide on the full queue. The window can hide the other media type.
    if (isMixed(queue)) saved.mixedQueue = true;
    if (isShuffle && items.length > 0 && shuffleIndices.length === queue.length)
        saved.shuffleOrder = shuffleIndices
            .filter((index) => index >= start && index < start + items.length)
            .map((index) => index - start);
    return saved;
}
