/** Loads new releases, hides them and looks up missing covers. */

import {
    useQuery,
    useQueryClient,
    type QueryClient,
} from "@tanstack/react-query";
import { useHideWithUndo } from "@/hooks/useHideWithUndo";
import { api } from "@/lib/api";
import type {
    NewReleases,
    ReleaseItem,
    ReleaseRadar,
} from "@/lib/api/recommendations";
import { queryKeys } from "@/lib/queryKeys";

/** Every like, dislike and import can change a list, and a read is cheap. */
const STALE_MS = 30 * 1000;
const REFRESH_MS = 60 * 60 * 1000;
const PENDING_REFRESH_MS = 15 * 1000;
/** Answers after which an open page stops waiting for the first lookup. */
const MAX_PENDING_ANSWERS = 20;
const MISSING_COVER_STALE_MS = 10 * 60 * 1000;

type ReleaseList = NewReleases | ReleaseRadar;
/** A list and how many answers in a row said that it is not ready. */
type Counted<T extends ReleaseList> = T & { pendingAnswers: number };

/** Count the answers that came while the server still looked up artists. */
export function countPending<T extends ReleaseList>(
    list: T,
    previous: { pendingAnswers: number } | undefined,
): Counted<T> {
    const before = previous?.pendingAnswers ?? 0;
    return { ...list, pendingAnswers: list.isPending ? before + 1 : 0 };
}

/** Ask again soon while the server still looks up artists, else hourly. */
export function nextReleaseRefresh(pendingAnswers = 0): number {
    const isWaiting =
        pendingAnswers > 0 && pendingAnswers < MAX_PENDING_ANSWERS;
    return isWaiting ? PENDING_REFRESH_MS : REFRESH_MS;
}

function useReleaseList<T extends ReleaseList>(
    queryKey: readonly string[],
    load: (signal: AbortSignal) => Promise<T>,
    enabled = true,
) {
    const client = useQueryClient();
    return useQuery<Counted<T>>({
        queryKey,
        queryFn: async ({ signal }) =>
            countPending(
                await load(signal),
                client.getQueryData<Counted<T>>(queryKey),
            ),
        staleTime: STALE_MS,
        refetchOnWindowFocus: true,
        refetchInterval: ({ state }) =>
            nextReleaseRefresh(state.data?.pendingAnswers),
        enabled,
    });
}

/** New releases of the artists that the listener follows. */
export function useNewReleasesQuery(enabled: boolean) {
    return useReleaseList<NewReleases>(
        queryKeys.newReleases(),
        (signal) => api.getNewReleases(20, signal),
        enabled,
    );
}

/** Everything that Release Radar shows. */
export function useReleaseRadarQuery() {
    return useReleaseList<ReleaseRadar>(queryKeys.releaseRadar(), (signal) =>
        api.getReleaseRadar(signal),
    );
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
        listKeys: [queryKeys.releaseLists()],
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
        queryFn: ({ signal }) => api.getReleaseCover(release, signal),
        enabled: enabled && release.coverPending,
        // The server may have missed a cover because a provider was down.
        staleTime: ({ state }) =>
            state.data?.coverUrl ? Infinity : MISSING_COVER_STALE_MS,
        retry: false,
    });
    return release.coverUrl ?? data?.coverUrl ?? null;
}
