/** Finds artists in the open Deezer catalog. */
import { z } from "zod";
import { normalizeForExactKey } from "../../utils/artistNormalization";
import {
    optionalCount,
    optionalText,
    parseRows,
} from "../catalogSearch/parseRows";
import { deezerService } from "../deezer";
import { cached } from "./sources";

const DAY_SECONDS = 24 * 60 * 60;
/** Search results checked for the artist. */
const SEARCH_ROWS = 10;

const artistRow = z
    .object({
        id: z.coerce.string().regex(/^\d+$/),
        name: z.string().trim().min(1),
        picture_xl: optionalText,
        nb_fan: optionalCount,
    })
    .transform((row) => ({
        id: row.id,
        name: row.name,
        image: row.picture_xl,
        fans: row.nb_fan ?? 0,
    }));

/** An artist in the Deezer catalog. */
export type DeezerArtist = z.output<typeof artistRow>;

/** Read raw Deezer artist rows. Broken rows are dropped. */
export function parseDeezerArtists(rows: unknown[]): DeezerArtist[] {
    return parseRows(rows, artistRow);
}

/**
 * An artist written exactly like the search wins, such as Her before H.E.R.
 * Only a vastly better known one beats it: "bjork" means Björk, and not the
 * artist with a handful of fans.
 */
const EXACT_SPELLING_WEIGHT = 1000;

/**
 * Find an artist by name, or null when Deezer lists nobody with that name. Of
 * several artists with the name, the one with the most fans is meant.
 */
export async function findDeezerArtist(
    name: string,
): Promise<DeezerArtist | null> {
    const key = normalizeForExactKey(name);
    if (!key) return null;
    const spelling = name.trim().toLowerCase();
    const weigh = (artist: DeezerArtist) =>
        (artist.fans + 1) *
        (artist.name.toLowerCase() === spelling ? EXACT_SPELLING_WEIGHT : 1);
    return cached(
        `deezer:artist-by-name:${spelling}`,
        7 * DAY_SECONDS,
        async () => {
            const rows = await deezerService.searchCatalog("artist", name, {
                limit: SEARCH_ROWS,
                index: 0,
            });
            const [best] = parseDeezerArtists(rows)
                .filter((artist) => normalizeForExactKey(artist.name) === key)
                .sort((left, right) => weigh(right) - weigh(left));
            return best ?? null;
        },
    );
}
