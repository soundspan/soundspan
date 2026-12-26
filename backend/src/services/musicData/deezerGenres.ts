/** The broad genres that Deezer sorts its catalog by. */
import { z } from "zod";
import { parseRows } from "../catalogSearch/parseRows";
import { deezerService } from "../deezer";
import { cached } from "./sources";

const MONTH_SECONDS = 30 * 24 * 60 * 60;

const genreRow = z.object({
    id: z.number().int(),
    name: z.string().trim().min(1),
});

/** Words of a fine genre and the Deezer genre that contains it, first match wins. */
const PARENT_GENRES: readonly [RegExp, string][] = [
    [/\b(hip[ -]?hop|rap|trap|drill|grime)\b/, "Rap/Hip Hop"],
    [/\b(metal|metalcore|djent|grindcore)\b/, "Metal"],
    [/\b(indie|alternative|shoegaze|grunge|emo|post-punk)\b/, "Alternative"],
    [/\b(r&b|rnb|rhythm and blues)\b/, "R&B"],
    [/\b(soul|funk|motown|disco)\b/, "Soul & Funk"],
    [/\b(house|edm|dance|trance)\b/, "Dance"],
    [
        /\b(electro|electronica?|techno|ambient|idm|dubstep|downtempo|synth\w*|drum and bass)\b/,
        "Electro",
    ],
    [/\b(jazz|bebop|bossa nova|swing)\b/, "Jazz"],
    [/\bblues\b/, "Blues"],
    [/\b(folk|singer-songwriter|americana)\b/, "Folk"],
    [/\b(reggae|dub|ska|dancehall)\b/, "Reggae"],
    [/\b(classical|baroque|opera|orchestral)\b/, "Classical"],
    [/\b(country|bluegrass)\b/, "Country"],
    [/\b(soundtrack|score)\b/, "Films/Games"],
    [/\b(rock|punk|prog)\b/, "Rock"],
    [/\bpop\b/, "Pop"],
];

async function loadGenres() {
    const genres = await cached("deezer:genres", MONTH_SECONDS, async () =>
        parseRows(await deezerService.readList(["genre"], {}), genreRow),
    );
    // Genre 0 stands for all music.
    return genres.filter(({ id }) => id > 0);
}

/** Find the Deezer genre that a genre name belongs to, or null. */
export async function findDeezerGenreId(genre: string): Promise<number | null> {
    const wanted = genre.trim().toLowerCase();
    const genres = await loadGenres();
    const byName = (name: string) =>
        genres.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
    const parent = PARENT_GENRES.find(([words]) => words.test(wanted));
    return (byName(wanted) ?? (parent && byName(parent[1])))?.id ?? null;
}

/** Names of Deezer genres in lower case, as other services write genres. */
export async function deezerGenreNames(
    ids: readonly number[],
): Promise<string[]> {
    if (ids.length === 0) return [];
    const names = new Map(
        (await loadGenres()).map(({ id, name }) => [id, name.toLowerCase()]),
    );
    return ids.flatMap((id) => names.get(id) ?? []);
}
