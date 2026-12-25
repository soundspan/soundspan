/** Catalogs that Search can query for music outside the library. */
export const CATALOG_PROVIDERS = [
    "lastfm",
    "deezer",
    "tidal",
    "youtube",
] as const;

/** One external music catalog. */
export type CatalogProvider = (typeof CATALOG_PROVIDERS)[number];

/** Result lists that a catalog can return. */
export const CATALOG_RESULT_TYPES = ["songs", "artists", "albums"] as const;

/** One kind of catalog result. */
export type CatalogResultType = (typeof CATALOG_RESULT_TYPES)[number];

/** A song found in an external catalog. */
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

/** An artist found in an external catalog. */
export interface CatalogArtist {
    provider: CatalogProvider;
    id: string;
    name: string;
    image: string | null;
    mbid: string | null;
    listeners: number | null;
}

/** An album found in an external catalog. */
export interface CatalogAlbum {
    provider: CatalogProvider;
    id: string;
    title: string;
    artist: string;
    image: string | null;
    /** Release kind in lower case, for example "album", "ep" or "single". */
    kind: string | null;
    year: number | null;
    trackCount: number | null;
}

/** A spelling correction that changed the search text. */
export interface CatalogAlias {
    original: string;
    canonical: string;
    mbid?: string;
}

/** One page of results from one catalog. */
export interface CatalogPage<Row> {
    items: Row[];
    hasMore: boolean;
    alias?: CatalogAlias | null;
}

/** What one adapter needs to load a page. Pages start at 1. */
export interface CatalogPageRequest {
    query: string;
    page: number;
    userId: string;
}

/** Highest song or album page that any catalog serves. */
export const MAX_CATALOG_PAGE = 6;
/** Rows per song or album page for catalogs with real paging. */
export const CATALOG_PAGE_SIZE = 50;
/** Artists per search. Artists have a single page. */
export const ARTIST_LIMIT = 30;

/** Report another page only while the catalog fills its pages. */
export function hasNextPage(rowCount: number, page: number): boolean {
    return rowCount >= CATALOG_PAGE_SIZE && page < MAX_CATALOG_PAGE;
}
