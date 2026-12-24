import { useMemo } from "react";
import { api } from "@/lib/api";
import type { CatalogProvider } from "@/lib/api/catalogSearch";
import { queryKeys } from "@/lib/queryKeys";
import { mergeCatalogSongs } from "../catalogMerge";
import type { DiscoverResult } from "../types";
import { type CatalogPages, describePages } from "./catalogPages";
import { useSettledArrivals } from "./useCatalogArrivals";
import { useProviderPages } from "./useProviderPages";

/** Songs from every catalog, merged and loaded page by page. */
export interface CatalogSongs extends CatalogPages {
    songs: DiscoverResult[];
}

function useProviderSongs(
    provider: CatalogProvider,
    query: string,
    enabled: boolean,
) {
    return useProviderPages(
        queryKeys.catalogSongs(provider, query),
        (page, signal) => api.searchCatalogSongs(provider, query, page, signal),
        enabled,
    );
}

/** Search every song catalog at once and show each one as it answers. */
export function useCatalogSongs(query: string, enabled: boolean): CatalogSongs {
    const deezer = useProviderSongs("deezer", query, enabled);
    const tidal = useProviderSongs("tidal", query, enabled);
    const youtube = useProviderSongs("youtube", query, enabled);
    const lastfm = useProviderSongs("lastfm", query, enabled);

    // A disabled query keeps its cached pages, which must not show elsewhere.
    const arrivals = useMemo(
        () =>
            enabled
                ? [deezer.data, tidal.data, youtube.data, lastfm.data].flatMap(
                      (data) => data?.pages ?? [],
                  )
                : [],
        [enabled, deezer.data, tidal.data, youtube.data, lastfm.data],
    );
    const { settled, isHolding } = useSettledArrivals(
        arrivals,
        [deezer, tidal, youtube, lastfm].some((search) => search.isLoading),
    );
    const songs = useMemo(
        () => mergeCatalogSongs(settled, query),
        [settled, query],
    );
    return {
        songs,
        ...describePages({ deezer, tidal, youtube, lastfm }, isHolding),
    };
}
