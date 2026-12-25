import { z } from "zod";
import { deezerService } from "../deezer";
import {
    optionalCount,
    optionalIsrc,
    optionalText,
    parseRows,
} from "./parseRows";
import {
    ARTIST_LIMIT,
    type CatalogArtist,
    type CatalogPage,
    type CatalogPageRequest,
    type CatalogSong,
    hasNextPage,
    SONG_PAGE_SIZE,
} from "./types";

const deezerId = z.union([z.string().min(1), z.number()]).transform(String);

const songRow = z
    .object({
        id: deezerId,
        title: z.string().trim().min(1),
        artist: z.object({ name: z.string().trim().min(1) }),
        album: z
            .object({ title: optionalText, cover_medium: optionalText })
            .nullish()
            .catch(null),
        duration: optionalCount,
        isrc: optionalIsrc,
    })
    .transform((row): CatalogSong => ({
        provider: "deezer",
        id: `deezer:${row.id}`,
        title: row.title,
        artist: row.artist.name,
        album: row.album?.title ?? null,
        durationSec: row.duration,
        image: row.album?.cover_medium ?? null,
        isrc: row.isrc,
        mbid: null,
        listeners: null,
    }));

const artistRow = z
    .object({
        id: deezerId,
        name: z.string().trim().min(1),
        picture_xl: optionalText,
    })
    .transform((row): CatalogArtist => ({
        provider: "deezer",
        id: `deezer:${row.id}`,
        name: row.name,
        image: row.picture_xl,
        mbid: null,
        listeners: null,
    }));

/** Load one page of Deezer songs. */
export async function loadDeezerSongs({
    query,
    page,
}: CatalogPageRequest): Promise<CatalogPage<CatalogSong>> {
    const rows = await deezerService.searchCatalog("track", query, {
        limit: SONG_PAGE_SIZE,
        index: (page - 1) * SONG_PAGE_SIZE,
    });
    return {
        items: parseRows(rows, songRow),
        hasMore: hasNextPage(rows.length, page),
    };
}

/** Load the Deezer artists for a search. */
export async function loadDeezerArtists({
    query,
}: CatalogPageRequest): Promise<CatalogPage<CatalogArtist>> {
    const rows = await deezerService.searchCatalog("artist", query, {
        limit: ARTIST_LIMIT,
        index: 0,
    });
    return { items: parseRows(rows, artistRow), hasMore: false };
}
