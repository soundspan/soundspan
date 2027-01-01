/** Lists the genres that have a visible song, with their counts. */
import type { Prisma } from "@prisma/client";
import {
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { prisma } from "../../utils/db";
import { cachedSingleflight } from "../../utils/singleflight";
import { searchCatalogGenres } from "../listenerTaste/genreCatalog";
import { artistTags, songTags, toGenreKey, toGenreKeys } from "./genreKey";

/** Songs read at a time. PostgreSQL limits the bound values of a query. */
const READ_BATCH = 5_000;
/** More genres than a library holds. The shared catalog query needs a limit. */
const WHOLE_CATALOG = 100_000_000;
/**
 * How long genre lists are kept. Long enough for a client to read the pages of
 * a genre one after the other, short enough that a library change shows up
 * soon.
 */
export const GENRE_CACHE_MS = 2 * 60 * 1000;

/** The songs that a feature shows. */
export interface VisibleSongs {
    track: Prisma.TrackWhereInput;
    albumLocation: Prisma.EnumAlbumLocationFilter;
}

/** A genre with the number of its visible songs and their albums. */
export interface GenreCount {
    value: string;
    songCount: number;
    albumCount: number;
}

/** Reads the genres that an artist gives to all its songs, by artist id. */
export async function loadArtistGenreKeys(
    albumLocation: Prisma.EnumAlbumLocationFilter,
): Promise<Map<string, Set<string>>> {
    const artists = await prisma.artist.findMany({
        where: { albums: { some: { location: albumLocation } } },
        select: { id: true, genres: true, userGenres: true },
    });
    return new Map(
        artists.map((artist) => [artist.id, toGenreKeys(artistTags(artist))]),
    );
}

async function* readVisibleSongs(visible: Prisma.TrackWhereInput) {
    let lastId = "";
    for (;;) {
        const songs = await prisma.track.findMany({
            where: { ...visible, id: { gt: lastId } },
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

async function countGenreMembers(
    visible: VisibleSongs,
): Promise<Map<string, GenreMembers>> {
    const artistKeys = await loadArtistGenreKeys(visible.albumLocation);
    const members = new Map<string, GenreMembers>();
    for await (const songs of readVisibleSongs(visible.track)) {
        for (const song of songs) {
            const ofArtist = artistKeys.get(song.album.artistId) ?? [];
            const ofSong = toGenreKeys(songTags(song));
            for (const key of new Set([...ofArtist, ...ofSong])) {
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
export async function listGenreCounts(
    visible: VisibleSongs,
): Promise<GenreCount[]> {
    const catalog = await searchCatalogGenres({
        q: "",
        limit: WHOLE_CATALOG,
        cursor: null,
    });
    const members = await countGenreMembers(visible);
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

/** The genres of all songs that the library shows, read once per lifetime. */
export const loadLibraryGenreCounts = cachedSingleflight(
    () =>
        listGenreCounts({
            track: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
            albumLocation: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
        }),
    GENRE_CACHE_MS,
);
