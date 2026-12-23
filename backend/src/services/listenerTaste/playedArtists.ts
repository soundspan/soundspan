import { prisma } from "../../utils/db";

const NAME_PAGE_SIZE = 20;

type NamePageReader = (after: string) => Promise<{ artist: string }[]>;

const foldName = (name: string) => name.trim().toLowerCase();

/** Page through played library artist names, hidden and removed music included. */
async function readLibraryNames(userId: string, after: string) {
    const rows = await prisma.artist.findMany({
        where: {
            name: { gt: after },
            albums: {
                some: { tracks: { some: { plays: { some: { userId } } } } },
            },
        },
        orderBy: { name: "asc" },
        select: { name: true },
        take: NAME_PAGE_SIZE,
    });
    return rows.map((row) => ({ artist: row.name }));
}

/** One pager per listening source, each in name order. */
function nameReaders(userId: string): NamePageReader[] {
    const page = (after: string) => ({
        where: { plays: { some: { userId } }, artist: { gt: after } },
        orderBy: { artist: "asc" as const },
        take: NAME_PAGE_SIZE,
    });
    // Each result is named so that groupBy infers its type from the arguments.
    return [
        (after) => readLibraryNames(userId, after),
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
 * library, on TIDAL and on YouTube Music together. History counts even when the
 * music is hidden or removed. A name counts once across sources and letter
 * case. Reading stops as soon as the answer is known.
 */
export async function hasPlayedArtists(
    userId: string,
    wanted: number,
): Promise<boolean> {
    const seen = new Set<string>();
    for (const read of nameReaders(userId)) {
        let after = "";
        while (seen.size < wanted) {
            const rows = await read(after);
            for (const row of rows) seen.add(foldName(row.artist));
            if (rows.length < NAME_PAGE_SIZE) break;
            after = rows[rows.length - 1].artist;
        }
    }
    return seen.size >= wanted;
}
