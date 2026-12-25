import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queryKeys";

/** Every like and dislike can change the row, and a read is cheap. */
const STALE_MS = 30 * 1000;
const REFRESH_MS = 60 * 60 * 1000;

/** The global song chart in the order that fits the listener. */
export function useTrendingSongsQuery(enabled: boolean) {
    return useQuery({
        queryKey: queryKeys.trendingSongs(),
        queryFn: ({ signal }) => api.getTrendingSongs(20, signal),
        staleTime: STALE_MS,
        refetchOnWindowFocus: true,
        refetchInterval: REFRESH_MS,
        enabled,
    });
}
