/** Leaves disliked songs out of generated mixes. */
import { findDislikedTrackIds } from "../trackDislikes";
import type { ProgrammaticMix } from "./shared";

/**
 * Drop the listener's disliked songs from mixes. Apply it to every answer, not
 * to the cached mixes, so that a dislike or its undo counts at once.
 */
export async function withoutDislikedSongs<
    T extends Pick<ProgrammaticMix, "trackIds" | "trackCount">,
>(userId: string, mixes: readonly T[]): Promise<T[]> {
    const disliked = await findDislikedTrackIds(
        userId,
        mixes.flatMap(({ trackIds }) => trackIds),
    );
    return mixes.map((mix) => {
        const trackIds = mix.trackIds.filter((id) => !disliked.has(id));
        const dropped = mix.trackIds.length - trackIds.length;
        return dropped === 0
            ? mix
            : { ...mix, trackIds, trackCount: trackIds.length };
    });
}
