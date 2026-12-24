import { z } from "zod";
import { lastFmService } from "../lastfm";
import { optionalCount, optionalText, parseRows } from "./parseRows";
import {
    ARTIST_LIMIT,
    type CatalogAlias,
    type CatalogArtist,
    type CatalogPage,
    type CatalogPageRequest,
    type CatalogSong,
    hasNextPage,
    CATALOG_PAGE_SIZE,
} from "./types";

const images = z.array(z.unknown()).catch([]);

const songRow = z
    .object({
        name: z.string().trim().min(1),
        artist: z.string().trim().min(1),
        mbid: optionalText,
        listeners: optionalCount,
        image: images,
    })
    .transform((row): CatalogSong => ({
        provider: "lastfm",
        id: `lastfm:${row.artist}:${row.name}`,
        title: row.name,
        artist: row.artist,
        album: null,
        durationSec: null,
        image: lastFmService.getBestImage(row.image),
        isrc: null,
        mbid: row.mbid,
        listeners: row.listeners,
    }));

const artistRow = z
    .object({
        name: z.string().trim().min(1),
        mbid: optionalText,
        listeners: optionalCount,
        image: images,
    })
    .transform((row): CatalogArtist => ({
        provider: "lastfm",
        id: `lastfm:${row.mbid ?? row.name}`,
        name: row.name,
        image: lastFmService.getBestImage(row.image),
        mbid: row.mbid,
        listeners: row.listeners,
    }));

/** Look up the usual spelling of an artist name. Null when the text stands. */
async function findAlias(query: string): Promise<CatalogAlias | null> {
    const correction = await lastFmService.lookUpArtistCorrection(query);
    if (!correction?.corrected) return null;
    return {
        original: query,
        canonical: correction.canonicalName,
        mbid: correction.mbid,
    };
}

/** Load one page of Last.fm songs. */
export async function loadLastFmSongs({
    query,
    page,
}: CatalogPageRequest): Promise<CatalogPage<CatalogSong>> {
    const alias = await findAlias(query);
    const { rows, received } = await lastFmService.searchCatalogTracks(
        alias?.canonical ?? query,
        { limit: CATALOG_PAGE_SIZE, page },
    );
    return {
        items: parseRows(rows, songRow),
        hasMore: hasNextPage(received, page),
        alias,
    };
}

/** Load the Last.fm artists for a search. */
export async function loadLastFmArtists({
    query,
}: CatalogPageRequest): Promise<CatalogPage<CatalogArtist>> {
    const alias = await findAlias(query);
    const rows = await lastFmService.searchCatalogArtists(
        alias?.canonical ?? query,
        ARTIST_LIMIT,
    );
    return { items: parseRows(rows, artistRow), hasMore: false, alias };
}
