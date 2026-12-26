import type { InvalidatingQueryClient } from "./libraryBrowseInvalidation";
import { queryKeys } from "./queryKeys";

/** Refresh every list that leaves out disliked songs or their artists. */
export function invalidateAfterDislikeChange(
    queryClient: InvalidatingQueryClient,
): void {
    for (const queryKey of [
        queryKeys.mixes(),
        queryKeys.mixAll(),
        queryKeys.trendingSongs(),
        queryKeys.forYou(),
        queryKeys.releaseLists(),
    ]) {
        void queryClient.invalidateQueries({ queryKey });
    }
}
