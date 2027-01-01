/**
 * Which visible songs carry a genre. `getGenres` counts with the same rule that
 * the genre lists select with, so the counts match the lists.
 */
import { Prisma } from "@prisma/client";
import { selectGenreIds } from "../../services/libraryRadioGenreCandidates";
import {
    listGenreCounts,
    loadArtistGenreKeys,
    type GenreCount,
} from "../../services/songGenres/genreCounts";
import { songTags, toGenreKeys } from "../../services/songGenres/genreKey";
import { prisma } from "../../utils/db";
import { LIBRARY_TRACK_WHERE, SUBSONIC_ALBUM_LOCATION_WHERE } from "./shared";

/** Songs read at a time. PostgreSQL limits the bound values of a query. */
const READ_BATCH = 5_000;
/**
 * More rows than a library holds. The shared genre query needs a limit, but a
 * result that is cut off would repeat songs across pages.
 */
const WHOLE_LIBRARY = 100_000_000;

/** A visible song of a genre. */
export interface GenreSong {
    id: string;
    albumId: string;
    album: { title: string };
}

/** Lists the genres of `getGenres` with their counts. */
export const listSubsonicGenreCounts = (): Promise<GenreCount[]> =>
    listGenreCounts({
        track: LIBRARY_TRACK_WHERE,
        albumLocation: SUBSONIC_ALBUM_LOCATION_WHERE,
    });

/**
 * Returns the longest part of a key that PostgreSQL finds in every spelling.
 * `LOWER` changes only ASCII letters in a database with the C locale, so the
 * part holds ASCII and letters without case. It leaves out i and k, which can
 * stem from a dotted capital I and a Kelvin sign. It can be empty.
 */
function toSearchText(key: string): string {
    return key
        .split(/[ik]|[^\p{ASCII}\p{Lo}]/u)
        .reduce((longest, part) =>
            part.length > longest.length ? part : longest,
        );
}

function* inBatches(ids: string[]): Generator<string[]> {
    for (let start = 0; start < ids.length; start += READ_BATCH) {
        yield ids.slice(start, start + READ_BATCH);
    }
}

/** Loads the visible songs of the artists that have the genre. */
async function loadSongsByArtistGenre(key: string): Promise<GenreSong[]> {
    const artistIds = Array.from(
        await loadArtistGenreKeys(SUBSONIC_ALBUM_LOCATION_WHERE),
    )
        .filter(([, keys]) => keys.has(key))
        .map(([artistId]) => artistId);
    const found: GenreSong[][] = [];
    for (const ids of inBatches(artistIds)) {
        const songs = await prisma.track.findMany({
            where: {
                ...LIBRARY_TRACK_WHERE,
                album: {
                    location: SUBSONIC_ALBUM_LOCATION_WHERE,
                    artistId: { in: ids },
                },
            },
            select: {
                id: true,
                albumId: true,
                album: { select: { title: true } },
            },
        });
        found.push(songs);
    }
    return found.flat();
}

/** Loads the visible songs that have the genre among their own tags. */
async function loadSongsByOwnGenre(key: string): Promise<GenreSong[]> {
    // The candidates only have a tag with this text in it. Keep the exact ones.
    const candidateIds = await selectGenreIds(
        prisma,
        toSearchText(key),
        WHOLE_LIBRARY,
        Prisma.sql`TRUE`,
        () => true,
    );
    const found: GenreSong[][] = [];
    for (const ids of inBatches(candidateIds)) {
        const songs = await prisma.track.findMany({
            where: { ...LIBRARY_TRACK_WHERE, id: { in: ids } },
            select: {
                id: true,
                albumId: true,
                lastfmTags: true,
                essentiaGenres: true,
                album: { select: { title: true } },
            },
        });
        found.push(
            songs.filter((song) => toGenreKeys(songTags(song)).has(key)),
        );
    }
    return found.flat();
}

/** Loads every visible song of a genre key once, in no particular order. */
export async function loadGenreSongs(key: string): Promise<GenreSong[]> {
    // One after the other: after a failure, no read goes on without its caller.
    const byArtist = await loadSongsByArtistGenre(key);
    const byOwn = await loadSongsByOwnGenre(key);
    const songs = [...byArtist, ...byOwn];
    return Array.from(new Map(songs.map((song) => [song.id, song])).values());
}
