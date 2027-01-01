/**
 * Which visible songs carry a genre. `getGenres` counts with the same rule that
 * the genre lists select with, so the counts match the lists.
 */
import { Prisma } from "@prisma/client";
import { selectGenreIds } from "../../services/libraryRadioGenreCandidates";
import { searchCatalogGenres } from "../../services/listenerTaste/genreCatalog";
import { MAX_GENRE_LENGTH } from "../../services/listenerTaste/tastePolicy";
import { prisma } from "../../utils/db";
import { LIBRARY_TRACK_WHERE, SUBSONIC_ALBUM_LOCATION_WHERE } from "./shared";

/** Songs read at a time. PostgreSQL limits the bound values of a query. */
const READ_BATCH = 5_000;
/**
 * More rows than a library holds. The shared genre queries need a limit, but a
 * result that is cut off would lose genres or repeat songs across pages.
 */
const WHOLE_LIBRARY = 100_000_000;

/** A visible song of a genre. */
export interface GenreSong {
    id: string;
    albumId: string;
    album: { title: string };
}

/** One entry of `getGenres`. */
export interface GenreCount {
    value: string;
    songCount: number;
    albumCount: number;
}

/**
 * Folds a stored tag to the form that its spellings share. Returns null for a
 * tag that the genre catalog leaves out. The catalog groups with PostgreSQL
 * `LOWER`, which depends on the locale of the database. This form joins
 * everything that any locale joins: also the dotted capital I, and both forms
 * of a small sigma.
 */
export function toGenreKey(tag: unknown): string | null {
    if (typeof tag !== "string") return null;
    const label = tag.trim();
    if (label === "" || label.startsWith("_")) return null;
    const key = label
        .toLowerCase()
        .replace(/i\u0307/g, "i")
        .replace(/ς/g, "σ");
    return Array.from(key).length > MAX_GENRE_LENGTH ? null : key;
}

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

function toGenreKeys(tags: readonly unknown[]): Set<string> {
    return new Set(tags.map(toGenreKey).filter((key) => key !== null));
}

const songGenreKeys = (song: {
    lastfmTags: string[];
    essentiaGenres: string[];
}): Set<string> => toGenreKeys([...song.lastfmTags, ...song.essentiaGenres]);

const jsonTags = (value: Prisma.JsonValue): Prisma.JsonValue[] =>
    Array.isArray(value) ? value : [];

/** Reads the genres that an artist gives to all its songs, by artist id. */
async function loadArtistGenreKeys(): Promise<Map<string, Set<string>>> {
    const artists = await prisma.artist.findMany({
        where: {
            albums: { some: { location: SUBSONIC_ALBUM_LOCATION_WHERE } },
        },
        select: { id: true, genres: true, userGenres: true },
    });
    return new Map(
        artists.map(({ id, genres, userGenres }) => [
            id,
            toGenreKeys([...jsonTags(genres), ...jsonTags(userGenres)]),
        ]),
    );
}

async function* readVisibleSongs() {
    let lastId = "";
    for (;;) {
        const songs = await prisma.track.findMany({
            where: { ...LIBRARY_TRACK_WHERE, id: { gt: lastId } },
            select: {
                id: true,
                albumId: true,
                lastfmTags: true,
                essentiaGenres: true,
                album: { select: { artistId: true } },
            },
            orderBy: { id: "asc" },
            take: READ_BATCH,
        });
        yield songs;
        const last = songs.at(-1);
        if (!last || songs.length < READ_BATCH) return;
        lastId = last.id;
    }
}

interface GenreMembers {
    songs: number;
    albumIds: Set<string>;
}

async function countGenreMembers(): Promise<Map<string, GenreMembers>> {
    const artistKeys = await loadArtistGenreKeys();
    const members = new Map<string, GenreMembers>();
    for await (const songs of readVisibleSongs()) {
        for (const song of songs) {
            const ofArtist = artistKeys.get(song.album.artistId) ?? [];
            for (const key of new Set([...ofArtist, ...songGenreKeys(song)])) {
                const genre = members.get(key) ?? {
                    songs: 0,
                    albumIds: new Set<string>(),
                };
                genre.songs += 1;
                genre.albumIds.add(song.albumId);
                members.set(key, genre);
            }
        }
    }
    return members;
}

/** Lists the genres of the listener genre picker that have a visible song. */
export async function listGenreCounts(): Promise<GenreCount[]> {
    const catalog = await searchCatalogGenres({
        q: "",
        limit: WHOLE_LIBRARY,
        cursor: null,
    });
    const members = await countGenreMembers();
    const genres: GenreCount[] = [];
    // The catalog can list two spellings of one key. The most used one is kept.
    catalog.sort((left, right) => right.weight - left.weight);
    for (const { label } of catalog) {
        const key = toGenreKey(label) ?? "";
        const found = members.get(key);
        if (!found) continue;
        genres.push({
            value: label,
            songCount: found.songs,
            albumCount: found.albumIds.size,
        });
        members.delete(key);
    }
    return genres.sort((left, right) => left.value.localeCompare(right.value));
}

function* inBatches(ids: string[]): Generator<string[]> {
    for (let start = 0; start < ids.length; start += READ_BATCH) {
        yield ids.slice(start, start + READ_BATCH);
    }
}

/** Loads the visible songs of the artists that have the genre. */
async function loadSongsByArtistGenre(key: string): Promise<GenreSong[]> {
    const artistIds = Array.from(await loadArtistGenreKeys())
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
        found.push(songs.filter((song) => songGenreKeys(song).has(key)));
    }
    return found.flat();
}

/** Loads every visible song of a genre once, in no particular order. */
export async function loadGenreSongs(genre: string): Promise<GenreSong[]> {
    const key = toGenreKey(genre);
    if (key === null) return [];
    const [byArtist, byOwn] = await Promise.all([
        loadSongsByArtistGenre(key),
        loadSongsByOwnGenre(key),
    ]);
    const songs = [...byArtist, ...byOwn];
    return Array.from(new Map(songs.map((song) => [song.id, song])).values());
}
