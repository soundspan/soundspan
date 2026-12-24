import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { CatalogProvider } from "@/lib/api/catalogSearch";
import { queryKeys } from "@/lib/queryKeys";
import { mergeCatalogArtists } from "../catalogMerge";
import {
    CATALOG_STALE_MS,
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
        staleTime: CATALOG_STALE_MS,
        refetchOnReconnect: false,
    });
}

/** Search every artist catalog at once. Last.fm also corrects the spelling. */
export function useCatalogArtists(query: string, enabled: boolean) {
    const deezer = useProviderArtists("deezer", query, enabled);
    const tidal = useProviderArtists("tidal", query, enabled);
    const lastfm = useProviderArtists("lastfm", query, enabled);

    const arrivals = useMemo(
        () =>
            [deezer.data, tidal.data, lastfm.data].flatMap((page) =>
                page ? [page] : [],
            ),
        [deezer.data, tidal.data, lastfm.data],
    );
    const settled = useSettledArrivals(
        arrivals,
        deezer.isFetching || tidal.isFetching || lastfm.isFetching,
    );
    const artists = useMemo(
        () => mergeCatalogArtists(settled, query),
        [settled, query],
    );

    return {
        artists,
        alias: lastfm.data?.alias ?? null,
        isSearching: deezer.isLoading || tidal.isLoading || lastfm.isLoading,
    };
}
