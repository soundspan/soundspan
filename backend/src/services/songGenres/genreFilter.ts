/** Turns genres into a Prisma filter for the songs that have them. */
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import {
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { cachedSingleflight } from "../../utils/singleflight";
import type { RadioSelectionClient } from "../libraryRadioGenreCandidates";
import { GENRE_CACHE_MS } from "./genreCounts";
import { artistTags, songTags, toGenreKey, toGenreKeys } from "./genreKey";

/** Genre key to the spellings in which it is stored. */
type Spellings = Map<string, Set<string>>;

interface StoredSpellings {
    song: Spellings;
    artist: Spellings;
}

function groupSpellings(tags: Iterable<unknown>): Spellings {
    const spellings: Spellings = new Map();
    for (const tag of tags) {
        const key = toGenreKey(tag);
        if (key === null) continue;
        const stored = spellings.get(key) ?? new Set<string>();
        spellings.set(key, stored.add(tag as string));
    }
    return spellings;
}

/**
 * Reads how each genre is written. Prisma compares list elements exactly, so a
 * filter needs every stored spelling. The database groups equal tag lists.
 */
async function readSpellings(
    client: RadioSelectionClient,
): Promise<StoredSpellings> {
    const songs = await client.track.groupBy({
        by: ["lastfmTags", "essentiaGenres"],
        where: TRACK_VISIBLE_WHERE,
    });
    const artists = await client.artist.findMany({
        where: {
            albums: {
                some: {
                    location: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
                },
            },
        },
        select: { genres: true, userGenres: true },
    });
    return {
        song: groupSpellings(songs.flatMap(songTags)),
        artist: groupSpellings(artists.flatMap(artistTags)),
    };
}

const loadSpellings = cachedSingleflight(
    () => readSpellings(prisma),
    GENRE_CACHE_MS,
);

/**
 * PostgreSQL limits the bound values of a query, and a filter binds several. A
 * genre has a few spellings, so only a request with very many genres reaches
 * this, and then its songs come from a part of them.
 */
const MAX_SPELLINGS = 2_000;
/** Artists that hold genres which are no genre. A library has very few. */
const MAX_UNUSABLE_ARTISTS = 10_000;

const spellingsOf = (spellings: Spellings, keys: Set<string>): string[] =>
    [...keys]
        .flatMap((key) => [...(spellings.get(key) ?? [])])
        .slice(0, MAX_SPELLINGS);

/**
 * Builds a filter for the songs that have at least one of the genres, in any
 * case. It matches whole names and adds no visibility rule. Without a known
 * genre it matches nothing. A transaction reads through its own client, so that
 * it never waits for a second connection.
 */
export async function genreTrackWhere(
    genres: Iterable<string>,
    client: RadioSelectionClient = prisma,
): Promise<Prisma.TrackWhereInput> {
    const keys = toGenreKeys(genres);
    if (keys.size === 0) return { id: { in: [] } };
    const stored = await (client === prisma
        ? loadSpellings()
        : readSpellings(client));
    const ofSong = spellingsOf(stored.song, keys);
    const ofArtist = spellingsOf(stored.artist, keys);
    const sources: Prisma.TrackWhereInput[] = [];
    if (ofSong.length > 0) {
        sources.push(
            { lastfmTags: { hasSome: ofSong } },
            { essentiaGenres: { hasSome: ofSong } },
        );
    }
    if (ofArtist.length > 0) {
        const artist = {
            OR: ofArtist.flatMap((genre) => [
                { genres: { array_contains: [genre] } },
                { userGenres: { array_contains: [genre] } },
            ]),
        };
        sources.push({ album: { artist } });
    }
    return sources.length > 0 ? { OR: sources } : { id: { in: [] } };
}

/** Reads the matching songs with the columns that hold their genres. */
function readGenreColumns(where: Prisma.TrackWhereInput) {
    return prisma.track.findMany({
        where,
        select: {
            id: true,
            lastfmTags: true,
            essentiaGenres: true,
            album: {
                select: {
                    artist: { select: { genres: true, userGenres: true } },
                },
            },
        },
    });
}

type GenreColumns = Awaited<ReturnType<typeof readGenreColumns>>[number];

const genreKeysOf = (song: GenreColumns): Set<string> =>
    toGenreKeys([...songTags(song), ...artistTags(song.album.artist)]);

/** Reads the distinct genres of the matching songs, in lower case. */
export async function loadGenresOfTracks(
    where: Prisma.TrackWhereInput,
): Promise<string[]> {
    const songs = await readGenreColumns(where);
    return [...new Set(songs.flatMap((song) => [...genreKeysOf(song)]))];
}

/**
 * Finds which of the matching songs have the genre, in any case. It reads only
 * these songs, so use it for a short list of songs.
 */
export async function findTrackIdsWithGenre(
    where: Prisma.TrackWhereInput,
    genre: string,
): Promise<Set<string>> {
    const key = toGenreKey(genre);
    if (key === null) return new Set();
    const songs = await readGenreColumns(where);
    return new Set(
        songs.filter((song) => genreKeysOf(song).has(key)).map(({ id }) => id),
    );
}

/** An artist column without a list of genres. */
const EMPTY_GENRES = [
    { equals: Prisma.DbNull },
    { equals: Prisma.JsonNull },
    { equals: [] },
];
const isFilled = (value: Prisma.JsonValue): boolean =>
    value !== null && !(Array.isArray(value) && value.length === 0);

/**
 * Finds the artists that have only entries that are no genre, such as a blank
 * one from the metadata editor, or the single text of an old row. There are few,
 * and a filter cannot express it.
 */
async function findArtistIdsWithUnusableGenres(): Promise<string[]> {
    const artists = await prisma.artist.findMany({
        where: {
            albums: {
                some: {
                    location: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
                },
            },
        },
        select: { id: true, genres: true, userGenres: true },
    });
    return artists
        .filter(
            (artist) =>
                [artist.genres, artist.userGenres].some(isFilled) &&
                toGenreKeys(artistTags(artist)).size === 0,
        )
        .slice(0, MAX_UNUSABLE_ARTISTS)
        .map(({ id }) => id);
}

/** Old rows can hold no list at all, and a read shows them as an empty one. */
const sameTags = (tags: string[] | null) =>
    tags && tags.length > 0
        ? [{ equals: tags }]
        : [{ equals: null }, { isEmpty: true }];

/**
 * Builds a filter for the songs for which neither they nor their artist have a
 * genre. `candidates` narrows the songs that it reads.
 */
export async function withoutGenreWhere(
    candidates: Prisma.TrackWhereInput,
): Promise<Prisma.TrackWhereInput> {
    const artist = {
        OR: [
            {
                AND: [
                    { OR: EMPTY_GENRES.map((genres) => ({ genres })) },
                    { OR: EMPTY_GENRES.map((userGenres) => ({ userGenres })) },
                ],
            },
            { id: { in: await findArtistIdsWithUnusableGenres() } },
        ],
    };
    const withoutArtistGenre = { AND: [candidates, { album: { artist } }] };
    // A mark for a failed lookup also stands in the tags of a song.
    const tagLists = await prisma.track.groupBy({
        by: ["lastfmTags", "essentiaGenres"],
        where: withoutArtistGenre,
    });
    const withoutGenre = tagLists
        .filter((song) => toGenreKeys(songTags(song)).size === 0)
        .map((song) => ({
            AND: [
                {
                    OR: sameTags(song.lastfmTags).map((lastfmTags) => ({
                        lastfmTags,
                    })),
                },
                {
                    OR: sameTags(song.essentiaGenres).map((essentiaGenres) => ({
                        essentiaGenres,
                    })),
                },
            ],
        }));
    // Prisma drops an empty OR inside an AND, which would match every candidate.
    if (withoutGenre.length === 0) return { id: { in: [] } };
    return { AND: [withoutArtistGenre, { OR: withoutGenre }] };
}
