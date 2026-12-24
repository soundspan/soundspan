import { useInfiniteQuery } from "@tanstack/react-query";
import type { CatalogPage } from "@/lib/api/catalogSearch";
import { catalogFreshness, stampArrival } from "./useCatalogArrivals";

/**
 * Load one catalog page by page. The default single retry stays on. It joins
 * the load that is still running on the server, so an answer just after the
 * time limit still counts.
 */
export function useProviderPages<Row>(
    queryKey: readonly string[],
    load: (page: number, signal: AbortSignal) => Promise<CatalogPage<Row>>,
    enabled: boolean,
) {
    return useInfiniteQuery({
        queryKey,
        queryFn: ({ pageParam, signal }) =>
            stampArrival(load(pageParam, signal), pageParam),
        initialPageParam: 1,
        getNextPageParam: (last, _pages, page) =>
            last.hasMore ? page + 1 : undefined,
        enabled,
        staleTime: ({ state }) => catalogFreshness(state.data?.pages[0]),
        refetchOnReconnect: false,
    });
}
