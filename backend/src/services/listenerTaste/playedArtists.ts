import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";

const NAME_PAGE_SIZE = 20;

/** Visible tracks whose plays count as library listening. */
export const PLAYED_TRACK_WHERE = {
    ...TRACK_VISIBLE_WHERE,
    ...TRACK_BROWSE_WHERE,
};

type NamePageReader = (after: string) => Promise<{ artist: string }[]>;

const foldName = (name: string) => name.trim().toLowerCase();

function readLibraryArtists(userId: string, take: number) {
    return prisma.artist.findMany({
        where: {
            albums: {
                some: {
                    tracks: {
                        some: {
                            ...PLAYED_TRACK_WHERE,
                            plays: { some: { userId } },
                        },
                    },
                },
            },
        },
        select: { name: true },
        take,
    });
}

/** Page through distinct provider artist names, in name order. */
function providerReaders(userId: string): NamePageReader[] {
    const page = (after: string) => ({
        where: { plays: { some: { userId } }, artist: { gt: after } },
        orderBy: { artist: "asc" as const },
        take: NAME_PAGE_SIZE,
    });
    // Each result is named so that groupBy infers its type from the arguments.
    return [
        async (after) => {
            const rows = await prisma.trackTidal.groupBy({
                by: ["artist"],
                ...page(after),
            });
            return rows;
        },
        async (after) => {
            const rows = await prisma.trackYtMusic.groupBy({
                by: ["artist"],
                ...page(after),
            });
            return rows;
        },
    ];
}

/**
 * Whether the listener's whole history covers at least `wanted` artists in the
 * library, on TIDAL and on YouTube Music together. A provider artist counts
 * once across letter case, and not again when the library artist was played.
 * Reading stops as soon as the answer is known.
 */
export async function hasPlayedArtists(
    userId: string,
    wanted: number,
): Promise<boolean> {
    const library = await readLibraryArtists(userId, wanted);
    let missing = wanted - library.length;
    const seen = new Set(library.map((artist) => foldName(artist.name)));
    for (const read of providerReaders(userId)) {
        let after = "";
        while (missing > 0) {
            const rows = await read(after);
            const before = seen.size;
            for (const row of rows) seen.add(foldName(row.artist));
            missing -= seen.size - before;
            if (rows.length < NAME_PAGE_SIZE) break;
            after = rows[rows.length - 1].artist;
        }
    }
    return missing <= 0;
}
