/** Pure planning of the rows that replace a listener's saved choices. */
import type { CatalogGenre } from "./pickerPages";
import {
    normalizeGenre,
    resolveSavedArtists,
    type PlayableArtist,
    type SavedArtistRow,
} from "./tastePolicy";

/** A library artist, or an already saved row that may be unavailable. */
export type ArtistChoiceInput =
    | { artistId: string; preferenceId?: undefined }
    | { preferenceId: string; artistId?: undefined };

/** An artist row to insert. A kept row retains its id. */
export interface PlannedArtistRow {
    id?: string;
    artistId: string | null;
    artistMbid: string | null;
    artistName: string;
}

/** A genre row to insert. */
export interface PlannedGenreRow {
    genre: string;
    label: string;
}

/** Requested choices that match neither the library nor a saved row. */
export interface RejectedChoices {
    artistIds: string[];
    preferenceIds: string[];
    genres: string[];
}

interface ArtistPlan {
    rows: PlannedArtistRow[];
    rejected: Pick<RejectedChoices, "artistIds" | "preferenceIds">;
}

function toRow(
    row: SavedArtistRow | undefined,
    artist: PlayableArtist | null | undefined,
): PlannedArtistRow | null {
    if (artist) {
        return {
            id: row?.id,
            artistId: artist.id,
            artistMbid: artist.mbid,
            artistName: artist.name,
        };
    }
    return row
        ? {
              id: row.id,
              artistId: row.artistId,
              artistMbid: row.artistMbid,
              artistName: row.artistName,
          }
        : null;
}

/** Plan artist rows in request order, without duplicates. */
export function planArtistRows(
    choices: readonly ArtistChoiceInput[],
    saved: readonly SavedArtistRow[],
    playable: readonly PlayableArtist[],
): ArtistPlan {
    const resolved = resolveSavedArtists(saved, playable);
    const byPreference = new Map(
        resolved.map((entry) => [entry.row.id, entry]),
    );
    const byArtist = new Map(
        resolved.flatMap((entry) => {
            const artistId = entry.artist?.id ?? entry.row.artistId;
            return artistId ? [[artistId, entry] as const] : [];
        }),
    );
    const library = new Map(playable.map((artist) => [artist.id, artist]));
    const planned = new Map<string, PlannedArtistRow>();
    const rejected: ArtistPlan["rejected"] = {
        artistIds: [],
        preferenceIds: [],
    };
    for (const choice of choices) {
        const entry =
            choice.artistId === undefined
                ? byPreference.get(choice.preferenceId)
                : byArtist.get(choice.artistId);
        const artist =
            entry?.artist ??
            (choice.artistId === undefined
                ? null
                : library.get(choice.artistId));
        const row = toRow(entry?.row, artist);
        if (row) planned.set(row.artistId ?? `saved:${row.id}`, row);
        else if (choice.artistId === undefined)
            rejected.preferenceIds.push(choice.preferenceId);
        else rejected.artistIds.push(choice.artistId);
    }
    return { rows: [...planned.values()], rejected };
}

/** Plan genre rows in request order, without duplicates. */
export function planGenreRows(
    choices: readonly string[],
    saved: readonly PlannedGenreRow[],
    catalog: readonly CatalogGenre[],
): { rows: PlannedGenreRow[]; rejected: string[] } {
    const known = new Map<string, PlannedGenreRow>();
    for (const { genre, label } of [...saved, ...catalog]) {
        known.set(genre, { genre, label });
    }
    const wanted = [...new Set(choices.map(normalizeGenre))];
    return {
        rows: wanted.flatMap((genre) => known.get(genre) ?? []),
        rejected: wanted.filter((genre) => !known.has(genre)),
    };
}
