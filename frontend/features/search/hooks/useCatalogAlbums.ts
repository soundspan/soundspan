import { useMemo } from "react";
import { api } from "@/lib/api";
import type { CatalogProvider } from "@/lib/api/catalogSearch";
import { queryKeys } from "@/lib/queryKeys";
import { type ExternalAlbum, mergeCatalogAlbums } from "../catalogMerge";
import { type CatalogPages, describePages } from "./catalogPages";
import { useSettledArrivals } from "./useCatalogArrivals";
import { useProviderPages } from "./useProviderPages";

/** Albums from Deezer and TIDAL, merged and loaded page by page. */
export interface CatalogAlbums extends CatalogPages {
    albums: ExternalAlbum[];
}

function useProviderAlbums(
    provider: CatalogProvider,
    query: string,
    enabled: boolean,
) {
    return useProviderPages(
        queryKeys.catalogAlbums(provider, query),
        (page, signal) =>
            api.searchCatalogAlbums(provider, query, page, signal),
        enabled,
    );
}

/** Search the catalogs that list albums and show each one as it answers. */
export function useCatalogAlbums(
    query: string,
    enabled: boolean,
): CatalogAlbums {
    const deezer = useProviderAlbums("deezer", query, enabled);
    const tidal = useProviderAlbums("tidal", query, enabled);

    // A disabled query keeps its cached pages, which must not show elsewhere.
    const arrivals = useMemo(
        () =>
            enabled
                ? [deezer.data, tidal.data].flatMap((data) => data?.pages ?? [])
                : [],
        [enabled, deezer.data, tidal.data],
    );
    const { settled, isHolding } = useSettledArrivals(
        arrivals,
        deezer.isLoading || tidal.isLoading,
    );
    const albums = useMemo(
        () => mergeCatalogAlbums(settled, query),
        [settled, query],
    );
    return { albums, ...describePages({ deezer, tidal }, isHolding) };
}
