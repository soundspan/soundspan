/**
 * Marks that stand in `Track.lastfmTags` in place of tags. They tell a song
 * that was looked up from one that still waits.
 */

/** Lookups kept failing. A retry looks the song up again. */
export const LOOKUP_FAILED_TAG = "_lookup_failed";

/** Last.fm has no tags for the song. */
export const NOT_FOUND_TAG = "_not_found";

/** None of the tags of the song describes a mood. */
export const NO_MOOD_TAGS_TAG = "_no_mood_tags";

/** Every mark. A song holds at most one, and then no tags. */
export const TAG_MARKS = [
    LOOKUP_FAILED_TAG,
    NOT_FOUND_TAG,
    NO_MOOD_TAGS_TAG,
] as const;

/** Whether the tags hold more than such marks. */
export function hasMoodTags(
    tags: readonly string[] | null | undefined,
): boolean {
    return Boolean(tags?.some((tag) => tag && !tag.startsWith("_")));
}
