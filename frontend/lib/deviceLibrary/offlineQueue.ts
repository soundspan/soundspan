import {
    resolveQueueAdvance,
    type ResolveQueueAdvanceInput,
} from "@/lib/audio/queue-advance-policy";

/**
 * Finds the next queue entry that can play without the server. It visits each
 * entry at most once, so a repeating queue without saved music ends the search.
 */
export function findNextAvailableIndex(
    selection: Omit<ResolveQueueAdvanceInput, "action">,
    isAvailable: (index: number) => boolean,
): number | null {
    let { currentIndex } = selection;
    for (let step = 1; step < selection.queue.length; step += 1) {
        const next = resolveQueueAdvance({
            ...selection,
            action: "next",
            currentIndex,
        });
        if (next.kind === "stop") return null;
        if (isAvailable(next.index)) return next.index;
        currentIndex = next.index;
    }
    return null;
}
