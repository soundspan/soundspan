/** Finds the MusicBrainz ids of the artists whose releases a listener follows. */
import { prisma } from "../../utils/db";
import { decodeFederationIdentity } from "../../utils/federationDedup";
import { isRealArtistMbid } from "../../utils/musicIds";
import type { TasteSeed } from "../listenerTaste/tasteProfilePolicy";

/** Strongest artists of a listener whose releases are followed. */
export const MAX_FOLLOWED_ARTISTS = 200;

type ArtistRow = { id: string; normalizedName: string; mbid: string };

/** Id per name. A name that several artists share is null. */
function indexByName(rows: readonly ArtistRow[]): Map<string, string | null> {
    const byName = new Map<string, string | null>();
    for (const { normalizedName, mbid } of rows) {
        const isSame = (byName.get(normalizedName) ?? mbid) === mbid;
        const isShared = byName.get(normalizedName) === null || !isSame;
        byName.set(normalizedName, isShared ? null : mbid);
    }
    return byName;
}

/**
 * Map the MusicBrainz id of each followed artist to its weight, strongest
 * first. A streamed artist without a real id of its own uses the id of the only
 * stored artist with the same name. Artists without a real id are left out.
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
        .map((row) => ({
            ...row,
            // An artist of a peer can carry the real id in an encoded form.
            mbid: decodeFederationIdentity(row.mbid).toLowerCase(),
        }))
        .filter(({ mbid }) => isRealArtistMbid(mbid));
    const ownIds = new Map(real.map((row) => [row.id, row.mbid]));
    const namesakes = indexByName(real);
    const weights = new Map<string, number>();
    for (const { artistId, key, weight } of followed) {
        const mbid = ownIds.get(artistId ?? "") ?? namesakes.get(key);
        if (mbid) weights.set(mbid, Math.max(weight, weights.get(mbid) ?? 0));
    }
    return weights;
}
