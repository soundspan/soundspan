/**
 * Marks that stand in `Track.lastfmTags` in place of tags. They tell a song
 * that was looked up from one that still waits.
 */

/** Lookups kept failing. A retry looks the song up again. */
export const LOOKUP_FAILED_TAG = "_lookup_failed";

/** Whether the tags hold more than such marks. */
export function hasMoodTags(
    tags: readonly string[] | null | undefined,
): boolean {
    return Boolean(tags?.some((tag) => tag && !tag.startsWith("_")));
}
