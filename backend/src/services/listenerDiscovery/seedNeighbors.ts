/** Reads the similar artists that enrichment stored for a listener's artists. */
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import type { TasteSeed } from "../listenerTaste/tasteProfilePolicy";
import { parseSimilarArtists, type SeedNeighbors } from "./suggestionPolicy";

/** Strongest artists whose similar artists are read. */
export const MAX_SEEDS = 40;
/** Strongest artists checked for stored similar artists. */
const MAX_CHECKED_SEEDS = 400;

const isRow = (seeds: readonly TasteSeed[]): Prisma.ArtistWhereInput => ({
    OR: [
        { id: { in: seeds.flatMap((seed) => seed.artistId ?? []) } },
        { normalizedName: { in: seeds.map(({ key }) => key) } },
    ],
});

/**
 * Read the stored similar artists of the strongest seeds that have any. Many
 * seeds can have none, such as artists that were only streamed.
 */
export async function loadNeighbors(
    seeds: readonly TasteSeed[],
): Promise<SeedNeighbors[]> {
    const checked = seeds.slice(0, MAX_CHECKED_SEEDS);
    if (checked.length === 0) return [];
    const rows = await prisma.artist.findMany({
        where: {
            AND: [
                isRow(checked),
                { similarArtistsJson: { not: Prisma.DbNull } },
            ],
        },
        select: { id: true, normalizedName: true },
    });
    const ids = new Map([
        ...rows.map((row) => [row.normalizedName, row.id] as const),
        ...rows.map((row) => [row.id, row.id] as const),
    ]);
    const usable = checked
        .flatMap((seed) => {
            const id = ids.get(seed.artistId ?? "") ?? ids.get(seed.key);
            return id ? [{ seed, id }] : [];
        })
        .slice(0, MAX_SEEDS);
    const stored = await prisma.artist.findMany({
        where: { id: { in: usable.map(({ id }) => id) } },
        select: { id: true, similarArtistsJson: true },
    });
    const similar = new Map(
        stored.map((row) => [
            row.id,
            parseSimilarArtists(row.similarArtistsJson),
        ]),
    );
    return usable.map(({ seed, id }) => ({
        seed,
        similar: similar.get(id) ?? [],
    }));
}
