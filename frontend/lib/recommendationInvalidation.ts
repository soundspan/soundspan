import type { InvalidatingQueryClient } from "./libraryBrowseInvalidation";
import { queryKeys } from "./queryKeys";

/** The slice of a React Query client this helper needs. */
export interface RefreshingQueryClient extends InvalidatingQueryClient {
    cancelQueries: (filters: {
        queryKey: readonly unknown[];
    }) => Promise<unknown>;
}

/**
 * Refresh every list that leaves out disliked songs or their artists. Reads in
 * flight can still hold the old choice, so stop them first.
 */
export async function refreshAfterDislikeChange(
    queryClient: RefreshingQueryClient,
): Promise<void> {
    const affected = [
        queryKeys.mixes(),
        queryKeys.mixAll(),
        queryKeys.trendingSongs(),
        queryKeys.forYou(),
        queryKeys.releaseLists(),
    ];
    await Promise.all(
        affected.map((queryKey) => queryClient.cancelQueries({ queryKey })),
    );
    for (const queryKey of affected) {
        void queryClient.invalidateQueries({ queryKey });
    }
}
