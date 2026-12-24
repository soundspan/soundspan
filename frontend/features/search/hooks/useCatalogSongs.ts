import { useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { CatalogProvider } from "@/lib/api/catalogSearch";
import { queryKeys } from "@/lib/queryKeys";
import { mergeCatalogSongs } from "../catalogMerge";
import type { DiscoverResult } from "../types";
import {
    CATALOG_STALE_MS,
    stampArrival,
    useSettledArrivals,
} from "./useCatalogArrivals";

/** Songs from every catalog, merged and loaded page by page. */
export interface CatalogSongs {
    songs: DiscoverResult[];
    /** True until every catalog has answered or failed for the first page. */
    isSearching: boolean;
    hasMore: boolean;
    isLoadingMore: boolean;
    loadMore: () => void;
    failedProviders: CatalogProvider[];
}

function useProviderSongs(
    provider: CatalogProvider,
    query: string,
    enabled: boolean,
) {
    return useInfiniteQuery({
        queryKey: queryKeys.catalogSongs(provider, query),
        queryFn: ({ pageParam, signal }) =>
            stampArrival(
                api.searchCatalogSongs(provider, query, pageParam, signal),
            ),
        initialPageParam: 1,
        getNextPageParam: (last, _pages, page) =>
            last.hasMore ? page + 1 : undefined,
        enabled,
        staleTime: CATALOG_STALE_MS,
        refetchOnReconnect: false,
    });
}

/** Search every song catalog at once and show each one as it answers. */
export function useCatalogSongs(query: string, enabled: boolean): CatalogSongs {
    const deezer = useProviderSongs("deezer", query, enabled);
    const tidal = useProviderSongs("tidal", query, enabled);
    const youtube = useProviderSongs("youtube", query, enabled);
    const lastfm = useProviderSongs("lastfm", query, enabled);
    const searches = { deezer, tidal, youtube, lastfm };
    const all = Object.values(searches);

    const arrivals = useMemo(
        () =>
            [deezer.data, tidal.data, youtube.data, lastfm.data].flatMap(
                (data) => data?.pages ?? [],
            ),
        [deezer.data, tidal.data, youtube.data, lastfm.data],
    );
    const settled = useSettledArrivals(
        arrivals,
        all.some((search) => search.isFetching),
    );
    const songs = useMemo(
        () => mergeCatalogSongs(settled, query),
        [settled, query],
    );

    // A failed page ends that catalog. Asking again on each scroll check would
    // repeat the failure without end.
    const unfinished = all.filter(
        (search) => search.hasNextPage && !search.isError,
    );
    const loadMore = () => {
        for (const search of unfinished)
            if (!search.isFetching)
                void search.fetchNextPage({ cancelRefetch: false });
    };

    return {
        songs,
        isSearching: all.some((search) => search.isLoading),
        hasMore: unfinished.length > 0,
        isLoadingMore: all.some((search) => search.isFetchingNextPage),
        loadMore,
        failedProviders: (
            Object.keys(searches) as (keyof typeof searches)[]
        ).filter((provider) => searches[provider].isError),
    };
}
