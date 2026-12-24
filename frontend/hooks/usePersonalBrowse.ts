import { useEffect } from "react";
import { useQuery, useQueryClient, skipToken } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { hasApiErrorStatus } from "@/lib/api/core";
import { queryKeys, type BrowsePage } from "@/lib/queryKeys";
import { PROVIDER_STATUS_POSITIVE_TTL_MS } from "@/lib/providerStatus";
import { useProviderStatus } from "./useProviderStatus";

/** One personal YouTube Music playlist card. */
export type YtMusicMixPreview = Awaited<
    ReturnType<typeof api.getYtMusicMixes>
>["mixes"][number];
/** One row of TIDAL browse cards. */
export type TidalBrowseShelf = Awaited<
    ReturnType<typeof api.getTidalHomeShelves>
>["shelves"][number];
/** A playlist, album or mix shown on a TIDAL shelf. */
export type TidalBrowseShelfItem = TidalBrowseShelf["contents"][number];
/** One TIDAL genre or mood group. */
export type TidalGenre = Awaited<
    ReturnType<typeof api.getTidalGenres>
>["genres"][number];
/** One TIDAL mix card. */
export type TidalMixPreview = Awaited<
    ReturnType<typeof api.getTidalMixes>
>["mixes"][number];

type Options = { enabled?: boolean };

function retryBrowse(count: number, error: unknown) {
    if (count >= 1) return false;
    // Retry a browser timeout, a transport failure or a transient server failure.
    return (
        error instanceof TypeError ||
        [408, 500, 502, 503].some((status) => hasApiErrorStatus(error, status))
    );
}

function usePersonalBrowse<T>(
    page: BrowsePage,
    read: (signal: AbortSignal) => Promise<T[]>,
    enabled = true,
) {
    const provider = page[1] === "tidal" ? "tidal" : "youtube";
    const { userId, status, available, isStatusResolved } = useProviderStatus(
        provider,
        { enabled, requireLink: true },
    );
    const linked = enabled && !!userId && isStatusResolved && available;
    const dropped = enabled && !!userId && isStatusResolved && !available;
    const client = useQueryClient();
    useEffect(() => {
        // The next link may be another account, so forget this one's pages.
        if (!dropped) return;
        client.removeQueries({
            queryKey:
                provider === "tidal"
                    ? queryKeys.browseTidalAll()
                    : queryKeys.browseYtMusicMixes(),
        });
    }, [client, dropped, provider]);
    // The shared account and a personal link show different pages.
    const scope = status?.sharedAccount ? { userId, shared: true } : { userId };
    const result = useQuery<T[]>({
        // A confirmed link reuses its pages. This tab cannot see a relink
        // made elsewhere while the link stays confirmed here.
        queryKey: queryKeys.personalBrowse(page, linked ? scope : null),
        enabled: linked,
        queryFn: linked
            ? async ({ signal }) => {
                  const items = await read(signal);
                  signal.throwIfAborted();
                  return items;
              }
            : skipToken,
        staleTime: 5 * 60 * 1000,
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
        retry: retryBrowse,
    });
    // A failed refresh may mean the connection changed. Hide private rows
    // until a fresh read succeeds, even if a second attempt fails differently.
    return result.isError
        ? {
              ...result,
              data: undefined,
              isLoadingError: true,
              isRefetchError: false,
          }
        : result;
}

/** Read YouTube Music mix previews for the linked account. */
export function useYtMusicMixesQuery(options?: Options) {
    return usePersonalBrowse(
        queryKeys.browseYtMusicMixes(),
        async (signal) => (await api.getYtMusicMixes(signal)).mixes,
        options?.enabled,
    );
}

/** Read TIDAL Home shelves for the linked account. */
export function useTidalHomeShelvesQuery(options?: Options) {
    return usePersonalBrowse(
        queryKeys.browseTidalHome(),
        async (signal) => (await api.getTidalHomeShelves(signal)).shelves,
        options?.enabled,
    );
}

/** Read TIDAL Explore shelves for the linked account. */
export function useTidalExploreShelvesQuery(options?: Options) {
    return usePersonalBrowse(
        queryKeys.browseTidalExplore(),
        async (signal) => (await api.getTidalExploreShelves(signal)).shelves,
        options?.enabled,
    );
}

/** Read TIDAL genres for the linked account. */
export function useTidalGenresQuery(options?: Options) {
    return usePersonalBrowse(
        queryKeys.browseTidalGenres(),
        async (signal) => (await api.getTidalGenres(signal)).genres,
        options?.enabled,
    );
}

/** Read TIDAL moods for the linked account. */
export function useTidalMoodsQuery(options?: Options) {
    return usePersonalBrowse(
        queryKeys.browseTidalMoods(),
        async (signal) => (await api.getTidalMoods(signal)).moods,
        options?.enabled,
    );
}

/** Read TIDAL mix previews for the linked account. */
export function useTidalMixesQuery(options?: Options) {
    return usePersonalBrowse(
        queryKeys.browseTidalMixes(),
        async (signal) => (await api.getTidalMixes(signal)).mixes,
        options?.enabled,
    );
}
