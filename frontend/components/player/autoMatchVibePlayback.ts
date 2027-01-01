import { listUpcomingIndices } from "@/lib/audio/queue-advance-policy";

/** The player state that decides whether the music queue has ended. */
export interface AutoMatchVibeQueueEndInput {
    playbackType: "track" | "audiobook" | "podcast" | null;
    queueLength: number;
    currentIndex: number;
    isShuffle: boolean;
    shuffleIndices: readonly number[];
    repeatMode: "off" | "one" | "all";
    isListenTogether: boolean;
}

/**
 * Whether automatic Match Vibe may replace the queue: the playing song is the
 * last one in play order, which is the shuffle order while shuffle is on.
 */
export function shouldAutoMatchVibeAtQueueEnd(
    input: AutoMatchVibeQueueEndInput,
): boolean {
    if (input.playbackType !== "track") return false;
    if (input.isListenTogether) return false;
    if (input.repeatMode !== "off") return false;
    if (input.queueLength <= 0) return false;
    const queue = { length: input.queueLength };
    return listUpcomingIndices({ ...input, queue }).length === 0;
}
