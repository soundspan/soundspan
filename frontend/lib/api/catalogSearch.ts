/** Music catalogs that Search queries for songs outside the library. */
/** The catalogs accept no longer text. */
export const MAX_CATALOG_QUERY_LENGTH = 200;

export type CatalogProvider = "lastfm" | "deezer" | "tidal" | "youtube";

/** A song from an external catalog. */
export interface CatalogSong {
    provider: CatalogProvider;
    id: string;
    title: string;
    artist: string;
    album: string | null;
    durationSec: number | null;
    image: string | null;
    isrc: string | null;
    mbid: string | null;
    listeners: number | null;
    tidalTrackId?: number;
    youtubeVideoId?: string;
}

/** An artist from an external catalog. */
export interface CatalogArtist {
    provider: CatalogProvider;
    id: string;
    name: string;
    image: string | null;
    mbid: string | null;
    listeners: number | null;
}

/** One page from one catalog. */
export interface CatalogPage<Row> {
    provider: CatalogProvider;
    /** False when this listener cannot use the provider. */
    available: boolean;
    items: Row[];
    hasMore: boolean;
    /** Corrected artist spelling that Last.fm searched for. */
    alias: { original: string; canonical: string; mbid?: string } | null;
}
