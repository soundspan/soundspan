/** Loads new releases, hides them and looks up missing covers. */

import { useQuery, type Query, type QueryClient } from "@tanstack/react-query";
import { useHideWithUndo } from "@/hooks/useHideWithUndo";
import { api } from "@/lib/api";
import type {
    NewReleases,
    ReleaseItem,
    ReleaseRadar,
} from "@/lib/api/recommendations";
import { queryKeys } from "@/lib/queryKeys";

const STALE_MS = 5 * 60 * 1000;
const REFRESH_MS = 60 * 60 * 1000;
const PENDING_REFRESH_MS = 15 * 1000;
/** Answers after which an open page stops waiting for the first lookup. */
const MAX_PENDING_ANSWERS = 20;
const MISSING_COVER_STALE_MS = 10 * 60 * 1000;

type ReleaseList = NewReleases | ReleaseRadar;

/** Ask again soon while the server prepares the first list, else hourly. */
export function nextReleaseRefresh(
    isPending: boolean | undefined,
    answers: number,
): number {
    return isPending && answers < MAX_PENDING_ANSWERS
        ? PENDING_REFRESH_MS
        : REFRESH_MS;
}

const listOptions = {
    staleTime: STALE_MS,
    refetchOnWindowFocus: true,
};

const refreshOf = <T extends ReleaseList>({ state }: Query<T>) =>
    nextReleaseRefresh(state.data?.isPending, state.dataUpdateCount);

/** New releases of the artists that the listener follows. */
export function useNewReleasesQuery(enabled: boolean) {
    return useQuery<NewReleases>({
        queryKey: queryKeys.newReleases(),
        queryFn: ({ signal }) => api.getNewReleases(20, signal),
        refetchInterval: refreshOf,
        enabled,
        ...listOptions,
    });
}

/** Everything that Release Radar shows. */
export function useReleaseRadarQuery() {
    return useQuery<ReleaseRadar>({
        queryKey: queryKeys.releaseRadar(),
        queryFn: ({ signal }) => api.getReleaseRadar(signal),
        refetchInterval: refreshOf,
        ...listOptions,
    });
}

function removeFromLists(client: QueryClient, { albumMbid }: ReleaseItem) {
    const keep = (releases: ReleaseItem[]) =>
        releases.filter((release) => release.albumMbid !== albumMbid);
    client.setQueryData<NewReleases>(
        queryKeys.newReleases(),
        (shelf) => shelf && { ...shelf, releases: keep(shelf.releases) },
    );
    client.setQueryData<ReleaseRadar>(
        queryKeys.releaseRadar(),
        (radar) =>
            radar && {
                ...radar,
                upcoming: keep(radar.upcoming),
                recent: keep(radar.recent),
            },
    );
}

/** Hide a release for good. The toast offers to undo it. */
export function useHideRelease() {
    return useHideWithUndo<ReleaseItem>({
        hide: ({ albumMbid }) => api.hideRelease(albumMbid),
        unhide: ({ albumMbid }) => api.unhideRelease(albumMbid),
        nameOf: ({ title }) => title,
        listKey: queryKeys.releaseLists(),
        remove: removeFromLists,
    });
}

/** Look up a cover that the server has not looked for yet. */
export function useReleaseCover(
    release: ReleaseItem,
    enabled: boolean,
): string | null {
    const { data } = useQuery({
        queryKey: queryKeys.releaseCover(release.albumMbid),
        queryFn: ({ signal }) => api.getReleaseCover(release.albumMbid, signal),
        enabled: enabled && release.coverPending,
        // The server may have missed a cover because a provider was down.
        staleTime: ({ state }) =>
            state.data?.coverUrl ? Infinity : MISSING_COVER_STALE_MS,
        retry: false,
    });
    return release.coverUrl ?? data?.coverUrl ?? null;
}
