/** Pure picker page shapes. */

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

/** Turn rows read with one extra row into a page and its next position. */
export function toGenrePage(
    rows: readonly CatalogGenre[],
    limit: number,
): PickerPage<GenreChoice, GenreCursor> {
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
        items: page.map(({ genre, label, local }) => ({ genre, label, local })),
        nextCursor:
            last && rows.length > limit
                ? { local: last.local, weight: last.weight, genre: last.genre }
                : null,
    };
}
