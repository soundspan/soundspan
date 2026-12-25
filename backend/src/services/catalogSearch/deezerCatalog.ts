import { z } from "zod";
import { deezerService } from "../deezer";
import {
    optionalCount,
    optionalIsrc,
    optionalText,
    parseRows,
    releaseKind,
} from "./parseRows";
import {
    ARTIST_LIMIT,
    type CatalogAlbum,
    type CatalogArtist,
    type CatalogPage,
    type CatalogPageRequest,
    type CatalogSong,
    hasNextPage,
    CATALOG_PAGE_SIZE,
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

const albumRow = z
    .object({
        id: deezerId,
        title: z.string().trim().min(1),
        artist: z.object({ name: z.string().trim().min(1) }),
        cover_medium: optionalText,
        record_type: releaseKind,
        nb_tracks: optionalCount,
    })
    .transform((row): CatalogAlbum => ({
        provider: "deezer",
        id: `deezer:${row.id}`,
        title: row.title,
        artist: row.artist.name,
        image: row.cover_medium,
        kind: row.record_type,
        year: null,
        trackCount: row.nb_tracks,
    }));

function pageBounds(page: number) {
    return { limit: CATALOG_PAGE_SIZE, index: (page - 1) * CATALOG_PAGE_SIZE };
}

/**
 * Find the best Deezer matches for one known song. It sends plain text, because
 * a search by field misses well-known songs.
 */
export async function findDeezerSong(
    artist: string,
    title: string,
): Promise<CatalogSong[]> {
    const rows = await deezerService.searchCatalog(
        "track",
        `${artist} ${title}`,
        { limit: 10, index: 0 },
    );
    return parseRows(rows, songRow);
}

/** Load one page of Deezer songs. */
export async function loadDeezerSongs({
    query,
    page,
}: CatalogPageRequest): Promise<CatalogPage<CatalogSong>> {
    const rows = await deezerService.searchCatalog(
        "track",
        query,
        pageBounds(page),
    );
    return {
        items: parseRows(rows, songRow),
        hasMore: hasNextPage(rows.length, page),
    };
}

/** Load one page of Deezer albums. */
export async function loadDeezerAlbums({
    query,
    page,
}: CatalogPageRequest): Promise<CatalogPage<CatalogAlbum>> {
    const rows = await deezerService.searchCatalog(
        "album",
        query,
        pageBounds(page),
    );
    return {
        items: parseRows(rows, albumRow),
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
