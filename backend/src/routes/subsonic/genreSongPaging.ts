import { createHash } from "node:crypto";
import { IdListCache } from "../../utils/idListCache";
import { cachedSingleflight } from "../../utils/singleflight";
import { listGenreCounts, loadGenreSongs, toGenreKey } from "./genreMembership";

/**
 * Long enough for a client to read the pages of a genre one after the other,
 * short enough that a library change shows up soon.
 */
const GENRE_CACHE_MS = 2 * 60 * 1000;

/**
 * Sorted song and album ids. The id limit keeps it at some 30 MB. A computation
 * can read the tags of the whole library, so only two run at the same time.
 */
const sortedIds = new IdListCache({
    ttlMs: GENRE_CACHE_MS,
    maxEntries: 200,
    maxIds: 500_000,
    maxRunning: 2,
});

/** Returns the result of `getGenres`, computed at most once per lifetime. */
export const loadGenreCounts = cachedSingleflight(
    listGenreCounts,
    GENRE_CACHE_MS,
);

/** Sorts by key. The id breaks a tie, so that pages never overlap. */
function sortIds(entries: Iterable<[id: string, key: string]>): string[] {
    const { compare } = new Intl.Collator("en");
    return Array.from(entries)
        .sort(
            ([leftId, leftKey], [rightId, rightKey]) =>
                compare(leftKey, rightKey) || compare(leftId, rightId),
        )
        .map(([id]) => id);
}

async function sortSongIds(key: string, dayKey: string): Promise<string[]> {
    const songs = await loadGenreSongs(key);
    const dailyKey = (id: string) =>
        createHash("sha256").update(`${dayKey}:${id}`).digest("hex");
    return sortIds(songs.map(({ id }): [string, string] => [id, dailyKey(id)]));
}

async function sortAlbumIds(key: string): Promise<string[]> {
    const songs = await loadGenreSongs(key);
    return sortIds(
        new Map(songs.map(({ albumId, album }) => [albumId, album.title])),
    );
}

/**
 * Returns one page of the songs of a genre, in an order that lasts a day. The
 * ids can be some minutes old, so load them with the visibility rule.
 */
export async function loadSongsByGenrePageIds(
    genre: string,
    dayKey: string,
    count: number,
    offset: number,
): Promise<string[]> {
    const key = toGenreKey(genre);
    if (key === null) return [];
    const ids = await sortedIds.read(`songs:${dayKey}:${key}`, () =>
        sortSongIds(key, dayKey),
    );
    return ids.slice(offset, offset + count);
}

/**
 * Returns one page of the albums with a song of a genre, by title. The ids can
 * be some minutes old, so load them with the visibility rule.
 */
export async function loadAlbumsByGenrePageIds(
    genre: string,
    size: number,
    offset: number,
): Promise<string[]> {
    const key = toGenreKey(genre);
    if (key === null) return [];
    const ids = await sortedIds.read(`albums:${key}`, () => sortAlbumIds(key));
    return ids.slice(offset, offset + size);
}
