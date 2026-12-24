import type { UseInfiniteQueryResult } from "@tanstack/react-query";
import type { CatalogProvider } from "@/lib/api/catalogSearch";

/** Loading state of a list that several catalogs fill page by page. */
export interface CatalogPages {
    /** True while the first answers wait for others to rank with them. */
    isHolding: boolean;
    /** True until every catalog has answered or failed for the first page. */
    isSearching: boolean;
    hasMore: boolean;
    isLoadingMore: boolean;
    loadMore: () => void;
    failedProviders: CatalogProvider[];
}

type ProviderSearch = Pick<
    UseInfiniteQueryResult,
    | "isLoading"
    | "isError"
    | "isFetching"
    | "isFetchingNextPage"
    | "hasNextPage"
    | "fetchNextPage"
>;

/** Report whether the catalogs can still add rows or have a failure to show. */
export function hasCatalogActivity(pages: CatalogPages): boolean {
    return (
        pages.hasMore || pages.isSearching || pages.failedProviders.length > 0
    );
}

/** Join the state of one search per catalog. */
export function describePages(
    searches: Partial<Record<CatalogProvider, ProviderSearch>>,
    isHolding: boolean,
): CatalogPages {
    const all = Object.values(searches);
    // A failed page ends that catalog. Asking again on each scroll check would
    // repeat the failure without end.
    const unfinished = all.filter(
        (search) => search.hasNextPage && !search.isError,
    );
    return {
        isHolding,
        isSearching: all.some((search) => search.isLoading),
        hasMore: unfinished.length > 0,
        isLoadingMore: all.some((search) => search.isFetchingNextPage),
        loadMore: () => {
            // The first page is not on screen yet, so its end is not either.
            if (isHolding) return;
            for (const search of unfinished)
                if (!search.isFetching)
                    void search.fetchNextPage({ cancelRefetch: false });
        },
        failedProviders: (Object.keys(searches) as CatalogProvider[]).filter(
            (provider) => searches[provider]?.isError,
        ),
    };
}
