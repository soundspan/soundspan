"use client";

import { useListenTogether } from "@/lib/listen-together-context";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";

/**
 * Tells whether playback goes, or may be about to go, to a Listen Together
 * group. Playing a list there would share a private ranking with the group.
 */
export function useGroupListening() {
    const { isInGroup, isLoading } = useListenTogether();
    return {
        isGroupListening:
            isInGroup || isLoading || isListenTogetherActiveOrPending(),
        /** Reads the session again. A group can start without a render here. */
        isGroupListeningNow: isListenTogetherActiveOrPending,
    };
}
