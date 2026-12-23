/** Pure picker page shapes and genre paging. */
import { normalizeGenre } from "./tastePolicy";

/** One selectable genre with its sort weight. */
export interface CatalogGenre {
    genre: string;
    label: string;
    local: boolean;
    /** Tracks that carry the genre, counted once per tag source. */
    weight: number;
}

/** Position after the last artist of a page. */
export interface ArtistCursor {
    local: boolean;
    name: string;
    id: string;
}

/** Position after the last genre of a page. */
export interface GenreCursor {
    local: boolean;
    weight: number;
    genre: string;
}

/** A validated picker page request. */
export interface PickerQuery<Cursor> {
    q: string;
    limit: number;
    cursor: Cursor | null;
}

/** One picker page and the position of the next one. */
export interface PickerPage<Item, Cursor> {
    items: Item[];
    nextCursor: Cursor | null;
}

/** A selectable artist. `local` is false when only a peer has the music. */
export interface ArtistChoice {
    artistId: string;
    name: string;
    local: boolean;
}

/** A selectable genre. `local` is false when only a peer has the music. */
export interface GenreChoice {
    genre: string;
    label: string;
    local: boolean;
}

/** Catalog order: local first, then most tracks, then name. */
export function compareGenres(
    left: Omit<CatalogGenre, "label">,
    right: Omit<CatalogGenre, "label">,
): number {
    if (left.local !== right.local) return left.local ? -1 : 1;
    if (left.weight !== right.weight) return right.weight - left.weight;
    if (left.genre === right.genre) return 0;
    return left.genre < right.genre ? -1 : 1;
}

/** Select one page from a catalog sorted local first, then by track count. */
export function pageGenreCatalog(
    catalog: readonly CatalogGenre[],
    { q, limit, cursor }: PickerQuery<GenreCursor>,
): PickerPage<GenreChoice, GenreCursor> {
    const needle = normalizeGenre(q);
    const matches = catalog.filter(
        (row) =>
            row.genre.includes(needle) &&
            (cursor === null || compareGenres(row, cursor) > 0),
    );
    const page = matches.slice(0, limit);
    const last = page.at(-1);
    return {
        items: page.map(({ genre, label, local }) => ({ genre, label, local })),
        nextCursor:
            last && matches.length > limit
                ? { local: last.local, weight: last.weight, genre: last.genre }
                : null,
    };
}
