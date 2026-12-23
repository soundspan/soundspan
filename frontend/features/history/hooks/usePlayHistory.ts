"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { MAX_RECENT_PLAYS, type StatisticsPeriodQuery } from "@/lib/api/plays";
import { useAuth } from "@/lib/auth-context";
import { queryKeys } from "@/lib/queryKeys";

// Plays arrive while the page is hidden and history can be cleared elsewhere,
// so every visit and every return to the tab reads again. Each read passes its
// abort signal on: the API layer shares a request without one, so a read after
// a clear could otherwise join a request that started before it.
const ALWAYS_FRESH = { staleTime: 0, refetchOnWindowFocus: true } as const;

/** Reads the listener's latest plays. */
export function useRecentPlays() {
    const { user } = useAuth();
    return useQuery({
        ...ALWAYS_FRESH,
        queryKey: queryKeys.recentPlays(user?.id, MAX_RECENT_PLAYS),
        queryFn: ({ signal }) => api.getRecentPlays(MAX_RECENT_PLAYS, signal),
        enabled: Boolean(user),
    });
}

/** The browser's IANA time zone. Browsers that hide it count days in UTC. */
function browserTimezone(): string {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return !timeZone || timeZone === "Etc/Unknown" ? "UTC" : timeZone;
}

/** Reads the listener's statistics in the browser's time zone. */
export function useListeningStatistics(query: StatisticsPeriodQuery) {
    const { user } = useAuth();
    const timezone = browserTimezone();
    return useQuery({
        ...ALWAYS_FRESH,
        queryKey: queryKeys.listeningStatistics(user?.id, query, timezone),
        queryFn: ({ signal }) =>
            api.getListeningStatistics(query, timezone, signal),
        enabled: Boolean(user),
    });
}

/**
 * Clears a range of the listener's history. A clear changes every period, so
 * it cancels running reads and drops all cached history. Nothing cached can
 * then show a deleted play. A failed request may still have cleared history,
 * so it does the same.
 */
export function useClearPlayHistory() {
    const queryClient = useQueryClient();
    return useMutation({
        scope: { id: "play-history" },
        // A paused clear would run on reconnect and delete plays made after the
        // listener confirmed it. Offline, it must fail at once instead.
        networkMode: "always",
        retry: false,
        mutationFn: (range: "7d" | "30d" | "365d" | "all") =>
            api.clearPlayHistory(range),
        onSettled: async () => {
            const queryKey = queryKeys.playHistoryAll();
            await queryClient.cancelQueries({ queryKey });
            void queryClient.resetQueries({ queryKey });
        },
    });
}
