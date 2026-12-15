/** Shared unranked playback ordering for stations and generated playlists. */
export { separateArtists } from "@soundspan/media-metadata-contract";

/**
 * Bounded local swap for similarity-ranked lists.
 *
 * Scans left-to-right; when items[i] shares an artist with items[i-1],
 * finds the nearest different-artist track within `maxSwapDistance` positions
 * ahead and swaps. Preserves rank order within a ±maxSwapDistance tolerance.
 *
 * O(n × maxSwapDistance) ≈ O(n) for small constant maxSwapDistance.
 */
export function separateArtistsPreservingOrder<T>(
    items: T[],
    getArtistKey: (item: T) => string,
    maxSwapDistance: number = 3,
): T[] {
    if (items.length <= 1) return items;

    const result = [...items];

    for (let i = 1; i < result.length; i++) {
        if (getArtistKey(result[i]) !== getArtistKey(result[i - 1])) continue;

        // Find nearest different-artist track within maxSwapDistance ahead
        const prevKey = getArtistKey(result[i - 1]);
        const searchEnd = Math.min(i + maxSwapDistance, result.length - 1);

        for (let j = i + 1; j <= searchEnd; j++) {
            if (getArtistKey(result[j]) !== prevKey) {
                [result[i], result[j]] = [result[j], result[i]];
                break;
            }
        }
    }

    return result;
}
