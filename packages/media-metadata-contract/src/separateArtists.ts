function groupByArtist<T>(items: readonly T[], key: (item: T) => string) {
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const artist = key(item);
        const bucket = groups.get(artist);
        if (bucket) bucket.push(item);
        else groups.set(artist, [item]);
    }
    return [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
}

/**
 * Playback ordering contract for unranked station tracks and browser shuffle.
 * Keep each artist in input order and minimize adjacent repeats, accounting
 * for an optional artist pinned before this list. Size ties use first appearance.
 * O(n + k log k) time and O(n) space for n tracks and k artists.
 */
export function separateArtists<T>(
    items: T[],
    getArtistKey: (item: T) => string,
    previousArtist?: string,
): T[] {
    if (items.length <= 1) return items;
    const buckets = groupByArtist(items, getArtistKey);
    const [artist, largest] = buckets[0];
    const result: T[] = [];
    let next = 0;
    let others = items.length - largest.length;

    // Keep the usual round-robin order until every remaining track from
    // another artist is needed as a separator for the largest group.
    for (let round = 0; round < (buckets[1]?.[1].length ?? 0); round++) {
        for (let i = 1; i < buckets.length; i++) {
            const group = buckets[i][1];
            if (round >= group.length) break; // All later groups are exhausted.
            const pinned = result.length === 0 && artist === previousArtist;
            if (!pinned && (i === 1 || largest.length - next > others)) {
                result.push(largest[next++]);
            }
            result.push(group[round]);
            others--;
        }
    }
    for (; next < largest.length; next++) result.push(largest[next]);
    return result;
}
