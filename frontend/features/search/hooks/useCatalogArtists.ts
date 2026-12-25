import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { CatalogProvider } from "@/lib/api/catalogSearch";
import { queryKeys } from "@/lib/queryKeys";
import { mergeCatalogArtists } from "../catalogMerge";
import {
    catalogFreshness,
    stampArrival,
    useSettledArrivals,
} from "./useCatalogArrivals";

function useProviderArtists(
    provider: CatalogProvider,
    query: string,
    enabled: boolean,
) {
    return useQuery({
        queryKey: queryKeys.catalogArtists(provider, query),
        queryFn: ({ signal }) =>
            stampArrival(api.searchCatalogArtists(provider, query, signal)),
        enabled,
        staleTime: ({ state }) => catalogFreshness(state.data),
        refetchOnReconnect: false,
    });
}

/** Search every artist catalog at once. Last.fm also corrects the spelling. */
export function useCatalogArtists(query: string, enabled: boolean) {
    const deezer = useProviderArtists("deezer", query, enabled);
    const tidal = useProviderArtists("tidal", query, enabled);
    const lastfm = useProviderArtists("lastfm", query, enabled);
    const searches = { deezer, tidal, lastfm };

    const arrivals = useMemo(
        () =>
            enabled
                ? [deezer.data, tidal.data, lastfm.data].flatMap((page) =>
                      page ? [page] : [],
                  )
                : [],
        [enabled, deezer.data, tidal.data, lastfm.data],
    );
    const isSearching = deezer.isLoading || tidal.isLoading || lastfm.isLoading;
    const { settled } = useSettledArrivals(arrivals, isSearching);
    const artists = useMemo(
        () => mergeCatalogArtists(settled, query),
        [settled, query],
    );

    return {
        artists,
        alias: (enabled && lastfm.data?.alias) || null,
        isSearching,
        failedProviders: (
            Object.keys(searches) as (keyof typeof searches)[]
        ).filter((provider) => searches[provider].isError),
    };
}
