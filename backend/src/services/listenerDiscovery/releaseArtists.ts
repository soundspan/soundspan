/** Finds the MusicBrainz ids of the artists whose releases a listener follows. */
import { prisma } from "../../utils/db";
import { isRealArtistMbid } from "../../utils/musicIds";
import type { TasteSeed } from "../listenerTaste/tasteProfilePolicy";

/** Strongest artists of a listener whose releases are followed. */
export const MAX_FOLLOWED_ARTISTS = 200;

type ArtistRow = { id: string; normalizedName: string; mbid: string };

function groupByName(rows: readonly ArtistRow[]): Map<string, string[]> {
    const groups = new Map<string, string[]>();
    for (const { normalizedName, mbid } of rows) {
        groups.set(normalizedName, [
            ...(groups.get(normalizedName) ?? []),
            mbid,
        ]);
    }
    return groups;
}

/**
 * Map the MusicBrainz id of each followed artist to its weight, strongest
 * first. A streamed artist without a real id of its own uses the ids of stored
 * artists with the same name. Artists without any real id are left out.
 */
export async function loadArtistWeights(
    seeds: readonly TasteSeed[],
): Promise<Map<string, number>> {
    const followed = seeds.slice(0, MAX_FOLLOWED_ARTISTS);
    if (followed.length === 0) return new Map();
    const rows = await prisma.artist.findMany({
        where: {
            OR: [
                { id: { in: followed.flatMap((seed) => seed.artistId ?? []) } },
                { normalizedName: { in: followed.map(({ key }) => key) } },
            ],
        },
        select: { id: true, normalizedName: true, mbid: true },
    });
    const real = rows
        .filter(({ mbid }) => isRealArtistMbid(mbid))
        .map((row) => ({ ...row, mbid: row.mbid.toLowerCase() }));
    const ownIds = new Map(real.map((row) => [row.id, row.mbid]));
    const namesakes = groupByName(real);
    const weights = new Map<string, number>();
    for (const { artistId, key, weight } of followed) {
        const own = ownIds.get(artistId ?? "");
        for (const mbid of own ? [own] : (namesakes.get(key) ?? [])) {
            weights.set(mbid, Math.max(weight, weights.get(mbid) ?? 0));
        }
    }
    return weights;
}
