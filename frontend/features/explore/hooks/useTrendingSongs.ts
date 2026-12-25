import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queryKeys";

/** Songs keep their place while the listener plays through the row. */
const STALE_MS = 10 * 60 * 1000;
const REFRESH_MS = 60 * 60 * 1000;

/** The global song chart in the order that fits the listener. */
export function useTrendingSongsQuery(enabled: boolean) {
    return useQuery({
        queryKey: queryKeys.trendingSongs(),
        queryFn: ({ signal }) => api.getTrendingSongs(20, signal),
        staleTime: STALE_MS,
        refetchInterval: REFRESH_MS,
        enabled,
    });
}
