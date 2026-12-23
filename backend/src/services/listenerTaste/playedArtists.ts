import { prisma } from "../../utils/db";

const NAME_PAGE_SIZE = 20;

/** Read one page of distinct recorded artist names, in name order. */
async function readRecordedArtists(
    userId: string,
    after: string,
): Promise<string[]> {
    const rows = await prisma.play.groupBy({
        by: ["recordedArtist"],
        where: { userId, recordedArtist: { gt: after } },
        orderBy: { recordedArtist: "asc" },
        take: NAME_PAGE_SIZE,
    });
    return rows.flatMap((row) => row.recordedArtist ?? []);
}

/**
 * Whether the listener's whole history covers at least `wanted` artists on all
 * sources. It reads the name recorded with each play, so removed music still
 * counts. A name counts once across sources and letter case. Reading stops as
 * soon as the answer is known.
 */
export async function hasPlayedArtists(
    userId: string,
    wanted: number,
): Promise<boolean> {
    const seen = new Set<string>();
    let after = "";
    while (seen.size < wanted) {
        const names = await readRecordedArtists(userId, after);
        for (const name of names) seen.add(name.trim().toLowerCase());
        if (names.length < NAME_PAGE_SIZE) break;
        after = names[names.length - 1];
    }
    return seen.size >= wanted;
}
