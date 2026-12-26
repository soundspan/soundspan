/** The best-known songs and albums of an artist or a genre. */
import { z } from "zod";
import {
    optionalCount,
    optionalText,
    parseRows,
    releaseKind,
} from "../catalogSearch/parseRows";
import { deezerService } from "../deezer";
import { lastFmService } from "../lastfm";
import { loadListenBrainzGenreAlbums } from "../listenBrainzMetadata";
import { findDeezerArtist } from "./deezerArtists";
import { findDeezerGenreId } from "./deezerGenres";
import { answerOrNothing, askSources, cached } from "./sources";

const WEEK_SECONDS = 7 * 24 * 60 * 60;
/** Albums read to find the best-known ones. Deezer does not sort them. */
const ALBUM_ROWS = 100;
/** Albums read from the chart of a genre. */
const GENRE_ROWS = 100;

/** A song in the form that Last.fm sends. */
export interface TopSong {
    name: string;
    url: string | null;
    /** Only Last.fm counts plays and listeners. */
    playcount?: string;
    listeners?: string;
    /** Length in seconds. */
    duration?: string;
    album?: { "#text": string };
}

/** An album in the form that Last.fm sends. */
export interface TopAlbum {
    name: string;
    /** Last.fm can send the bare name. */
    artist: { name: string } | string;
}

const deezerSong = z
    .object({
        title: z.string().trim().min(1),
        link: optionalText,
        duration: optionalCount,
        album: z.object({ title: optionalText }).nullish().catch(null),
    })
    .transform(({ title, link, duration, album }): TopSong => ({
        name: title,
        url: link,
        ...(duration && { duration: String(duration) }),
        ...(album?.title && { album: { "#text": album.title } }),
    }));

const deezerAlbum = z.object({
    title: z.string().trim().min(1),
    record_type: releaseKind,
    fans: optionalCount,
    artist: z
        .object({ name: z.string().trim().min(1) })
        .nullish()
        .catch(null),
});

/** Read the full albums of a list. Singles and EPs are left out. */
function parseAlbums(rows: unknown[]) {
    return parseRows(rows, deezerAlbum).filter(
        ({ record_type }) => record_type === "album",
    );
}

async function loadDeezerSongs(name: string, limit: number) {
    const artist = await findDeezerArtist(name);
    if (!artist) return [];
    return cached(
        `deezer:top-songs:${artist.id}:${limit}`,
        WEEK_SECONDS,
        async () =>
            parseRows(
                await deezerService.readList(["artist", artist.id, "top"], {
                    limit,
                }),
                deezerSong,
            ),
    );
}

async function loadDeezerAlbums(name: string): Promise<TopAlbum[]> {
    const artist = await findDeezerArtist(name);
    if (!artist) return [];
    return cached(`deezer:top-albums:${artist.id}`, WEEK_SECONDS, async () =>
        parseAlbums(
            await deezerService.readList(["artist", artist.id, "albums"], {
                limit: ALBUM_ROWS,
            }),
        )
            .sort((left, right) => (right.fans ?? 0) - (left.fans ?? 0))
            .map(({ title }) => ({ name: title, artist: { name } })),
    );
}

async function loadDeezerGenreAlbums(genre: string): Promise<TopAlbum[]> {
    const genreId = await findDeezerGenreId(genre);
    if (!genreId) return [];
    return cached(`deezer:genre-albums:${genreId}`, WEEK_SECONDS, async () =>
        parseAlbums(
            await deezerService.readList(["chart", String(genreId), "albums"], {
                limit: GENRE_ROWS,
            }),
        ).flatMap(({ title, artist }) =>
            artist ? [{ name: title, artist }] : [],
        ),
    );
}

/** Best-known songs of an artist. Empty when the lookup fails. */
export async function getArtistTopSongs(
    mbid: string,
    name: string,
    limit: number,
): Promise<TopSong[]> {
    const songs = await answerOrNothing(
        askSources<TopSong>([
            {
                name: "lastfm",
                load: () => lastFmService.getArtistTopTracks(mbid, name, limit),
            },
            { name: "deezer", load: () => loadDeezerSongs(name, limit) },
        ]),
    );
    return songs.slice(0, limit);
}

/** Best-known albums of an artist. Empty when the lookup fails. */
export async function getArtistTopAlbums(
    mbid: string,
    name: string,
    limit: number,
): Promise<TopAlbum[]> {
    const albums = await answerOrNothing(
        askSources<TopAlbum>([
            {
                name: "lastfm",
                load: () => lastFmService.getArtistTopAlbums(mbid, name, limit),
            },
            { name: "deezer", load: () => loadDeezerAlbums(name) },
        ]),
    );
    return albums.slice(0, limit);
}

/**
 * Known albums of a genre. Empty when the lookup fails. Deezer goes last: it
 * knows broad genres only, so a fine one gets the chart that contains it.
 */
export async function getGenreTopAlbums(
    genre: string,
    limit: number,
): Promise<TopAlbum[]> {
    const albums = await answerOrNothing(
        askSources<TopAlbum>([
            {
                name: "lastfm",
                load: () => lastFmService.getTopAlbumsByTag(genre, limit),
            },
            {
                name: "listenbrainz",
                load: () => loadListenBrainzGenreAlbums(genre),
            },
            { name: "deezer", load: () => loadDeezerGenreAlbums(genre) },
        ]),
    );
    return albums.slice(0, limit);
}
