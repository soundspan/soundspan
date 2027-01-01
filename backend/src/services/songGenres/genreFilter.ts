/** Turns genres into a Prisma filter for the songs that have them. */
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import {
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { TAG_MARKS } from "../../utils/moodTagMarkers";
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

const spellingsOf = (spellings: Spellings, keys: Set<string>): string[] =>
    [...keys].flatMap((key) => [...(spellings.get(key) ?? [])]);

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

/** Reads the distinct genres of the matching songs, in lower case. */
export async function loadGenresOfTracks(
    where: Prisma.TrackWhereInput,
): Promise<string[]> {
    const songs = await prisma.track.findMany({
        where,
        select: {
            lastfmTags: true,
            essentiaGenres: true,
            album: {
                select: {
                    artist: { select: { genres: true, userGenres: true } },
                },
            },
        },
    });
    const tags = songs.flatMap((song) => [
        ...songTags(song),
        ...artistTags(song.album.artist),
    ]);
    return [...toGenreKeys(tags)];
}

const NO_GENRES = [
    { equals: Prisma.DbNull },
    { equals: Prisma.JsonNull },
    { equals: [] },
];

/** Matches the songs for which neither they nor their artist have a genre. */
export const WITHOUT_GENRE_WHERE = {
    AND: [
        {
            OR: [
                { lastfmTags: { equals: null } },
                { lastfmTags: { isEmpty: true } },
                ...TAG_MARKS.map((mark) => ({
                    lastfmTags: { equals: [mark] },
                })),
            ],
        },
        {
            OR: [
                { essentiaGenres: { equals: null } },
                { essentiaGenres: { isEmpty: true } },
            ],
        },
        {
            album: {
                artist: {
                    AND: [
                        { OR: NO_GENRES.map((genres) => ({ genres })) },
                        { OR: NO_GENRES.map((userGenres) => ({ userGenres })) },
                    ],
                },
            },
        },
    ],
} satisfies Prisma.TrackWhereInput;
