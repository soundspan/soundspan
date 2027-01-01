/**
 * Pure queue-advance policy for the unified mixed-media play queue.
 *
 * Resolves next/previous navigation over a queue that may contain both
 * music tracks and podcast episodes. Episodes participate in queue order
 * (and in the shuffle pool) exactly like tracks; the caller dispatches the
 * resolved item to the appropriate playback path based on `kind`.
 */

import { moveItemInList } from "@/lib/queue-utils";

/** Minimal structural shape of a queue entry the policy needs. */
export interface QueueAdvancePolicyItem {
    /** "episode" for podcast episodes; missing/"track" means music track. */
    itemType?: string;
}

/** Repeat mode shared with the player state. */
export type QueueAdvanceRepeatMode = "off" | "one" | "all";

/** Direction of queue navigation. */
export type QueueAdvanceAction = "next" | "previous";

/** Input for {@link resolveQueueAdvance}. */
export interface ResolveQueueAdvanceInput {
    action: QueueAdvanceAction;
    queue: readonly QueueAdvancePolicyItem[];
    currentIndex: number;
    isShuffle: boolean;
    shuffleIndices: readonly number[];
    repeatMode: QueueAdvanceRepeatMode;
}

/**
 * Result of resolving a queue advance: the target queue index plus the kind
 * of media at that index, or `stop` when there is nowhere to go.
 */
export type QueueAdvanceResolution =
    | { kind: "track"; index: number }
    | { kind: "episode"; index: number }
    | { kind: "stop" };

function resolveSequentialIndex(
    action: QueueAdvanceAction,
    queueLength: number,
    currentIndex: number,
    repeatMode: QueueAdvanceRepeatMode,
): number | null {
    if (action === "next") {
        if (currentIndex < queueLength - 1 && currentIndex >= 0) {
            return currentIndex + 1;
        }
        if (repeatMode === "all") {
            return 0;
        }
        return null;
    }

    if (currentIndex > 0 && currentIndex <= queueLength - 1) {
        return currentIndex - 1;
    }
    return null;
}

function resolveShuffleIndex(
    action: QueueAdvanceAction,
    shuffleIndices: readonly number[],
    currentShufflePos: number,
    repeatMode: QueueAdvanceRepeatMode,
): number | null {
    if (action === "next") {
        if (currentShufflePos < shuffleIndices.length - 1) {
            return shuffleIndices[currentShufflePos + 1];
        }
        if (repeatMode === "all") {
            return shuffleIndices[0] ?? null;
        }
        return null;
    }

    if (currentShufflePos > 0) {
        return shuffleIndices[currentShufflePos - 1];
    }
    return null;
}

/** Position in the shuffle order, or -1 when sequential order applies. */
function resolveShufflePosition({
    isShuffle,
    shuffleIndices,
    currentIndex,
}: Pick<
    ResolveQueueAdvanceInput,
    "isShuffle" | "shuffleIndices" | "currentIndex"
>): number {
    return isShuffle ? shuffleIndices.indexOf(currentIndex) : -1;
}

/** The part of the player state that decides the play order. */
export interface PlayOrderInput extends Pick<
    ResolveQueueAdvanceInput,
    "currentIndex" | "isShuffle" | "shuffleIndices"
> {
    queue: { readonly length: number };
}

/**
 * Lists the queue positions that Next still reaches, in play order. Follows the
 * same shuffle rule as {@link resolveQueueAdvance} and ignores repeat modes.
 */
export function listUpcomingIndices(input: PlayOrderInput): number[] {
    const { queue, currentIndex, shuffleIndices } = input;
    const position = resolveShufflePosition(input);
    if (position >= 0) return shuffleIndices.slice(position + 1);
    return Array.from(
        { length: Math.max(0, queue.length - currentIndex - 1) },
        (_, offset) => currentIndex + 1 + offset,
    );
}

/** Splits the queue positions in play order at the playing item. */
export function splitPlayOrder(input: PlayOrderInput): {
    played: number[];
    upcoming: number[];
} {
    const { queue, currentIndex, isShuffle, shuffleIndices } = input;
    const isQueued = (index: number) => index >= 0 && index < queue.length;
    const upcoming = listUpcomingIndices(input).filter(isQueued);
    const ahead = new Set(upcoming);
    const all =
        isShuffle && shuffleIndices.length > 0
            ? shuffleIndices.filter(isQueued)
            : Array.from({ length: queue.length }, (_, index) => index);
    return {
        played: all.filter(
            (index) => index !== currentIndex && !ahead.has(index),
        ),
        upcoming,
    };
}

/**
 * Moves one upcoming item to the place of another in the shuffle order. Takes
 * and returns queue positions. Returns null when list order applies, so that
 * the caller moves the item in the queue itself.
 */
export function moveInShuffleOrder(
    input: PlayOrderInput,
    fromIndex: number,
    toIndex: number,
): number[] | null {
    const position = resolveShufflePosition(input);
    if (position < 0) return null;
    const order = [...input.shuffleIndices];
    const from = order.indexOf(fromIndex);
    const to = order.indexOf(toIndex);
    if (from <= position || to <= position) return order;
    return moveItemInList(order, from, to);
}

/**
 * Resolves the next/previous item over a mixed queue of tracks and podcast
 * episodes. Shuffle follows the provided shuffle order (episodes stay in the
 * pool); when the shuffle order does not contain the current index it falls
 * back to sequential order so playback never dead-ends on a stale order.
 */
export function resolveQueueAdvance(
    input: ResolveQueueAdvanceInput,
): QueueAdvanceResolution {
    const { action, queue, currentIndex, shuffleIndices, repeatMode } = input;
    if (queue.length === 0) return { kind: "stop" };

    const position = resolveShufflePosition(input);
    const targetIndex =
        position >= 0
            ? resolveShuffleIndex(action, shuffleIndices, position, repeatMode)
            : resolveSequentialIndex(
                  action,
                  queue.length,
                  currentIndex,
                  repeatMode,
              );

    if (
        targetIndex === null ||
        targetIndex < 0 ||
        targetIndex >= queue.length
    ) {
        return { kind: "stop" };
    }

    const target = queue[targetIndex];
    if (target?.itemType === "episode") {
        return { kind: "episode", index: targetIndex };
    }
    return { kind: "track", index: targetIndex };
}
