/** Similar artists as an artist page shows them, matched with the library. */
import { normalizeArtistName } from "../utils/artistNormalization";
import { prisma } from "../utils/db";
import { TRACK_VISIBLE_WHERE } from "../utils/librarySorting";
import { resolveArtistImage } from "./metadata/artistImageResolver";

/** One similar artist from storage or from a provider. */
interface SimilarArtistInput {
    name: string;
    mbid?: string | null;
    match: number;
}

async function findLibraryArtists(similar: readonly SimilarArtistInput[]) {
    const mbids = similar.flatMap(({ mbid }) => mbid || []);
    const rows = await prisma.artist.findMany({
        where: {
            OR: [
                {
                    normalizedName: {
                        in: similar.map(({ name }) =>
                            normalizeArtistName(name),
                        ),
                    },
                },
                ...(mbids.length > 0 ? [{ mbid: { in: mbids } }] : []),
            ],
        },
        select: {
            id: true,
            name: true,
            normalizedName: true,
            mbid: true,
            heroUrl: true,
            _count: {
                select: {
                    albums: {
                        where: {
                            location: "LIBRARY",
                            tracks: { some: TRACK_VISIBLE_WHERE },
                        },
                    },
                },
            },
        },
    });
    const byName = new Map(
        rows.map((row) => [
            row.normalizedName || normalizeArtistName(row.name),
            row,
        ]),
    );
    const byMbid = new Map(rows.map((row) => [row.mbid, row]));
    return ({ name, mbid }: SimilarArtistInput) =>
        (mbid ? byMbid.get(mbid) : undefined) ??
        byName.get(normalizeArtistName(name));
}

async function findImage({
    name,
    mbid,
}: SimilarArtistInput): Promise<string | null> {
    try {
        const image = await resolveArtistImage({ artistName: name, mbid });
        return image?.url ?? null;
    } catch {
        return null;
    }
}

/** Describe similar artists in order. A library artist keeps its own picture. */
export async function buildSimilarArtistCards(
    similar: readonly SimilarArtistInput[],
) {
    const findInLibrary = await findLibraryArtists(similar);
    return Promise.all(
        similar.map(async (artist) => {
            const known = findInLibrary(artist);
            return {
                id: known?.id || artist.name,
                name: artist.name,
                mbid: artist.mbid || null,
                coverArt: known?.heroUrl || (await findImage(artist)),
                // The number of all albums would need a MusicBrainz request.
                albumCount: 0,
                ownedAlbumCount: known?._count?.albums || 0,
                weight: artist.match,
                inLibrary: Boolean(known),
            };
        }),
    );
}
