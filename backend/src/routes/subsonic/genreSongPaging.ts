import { createHash } from "node:crypto";
import { loadGenreSongs } from "./genreMembership";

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

/** Returns one page of the songs of a genre, in an order that lasts a day. */
export async function loadSongsByGenrePageIds(
    genre: string,
    dayKey: string,
    count: number,
    offset: number,
): Promise<string[]> {
    const songs = await loadGenreSongs(genre);
    const dailyKey = (id: string) =>
        createHash("sha256").update(`${dayKey}:${id}`).digest("hex");
    return sortIds(
        songs.map(({ id }): [string, string] => [id, dailyKey(id)]),
    ).slice(offset, offset + count);
}

/** Returns one page of the albums with a song of a genre, by title. */
export async function loadAlbumsByGenrePageIds(
    genre: string,
    size: number,
    offset: number,
): Promise<string[]> {
    const songs = await loadGenreSongs(genre);
    const titles = new Map(
        songs.map(({ albumId, album }) => [albumId, album.title]),
    );
    return sortIds(titles).slice(offset, offset + size);
}
