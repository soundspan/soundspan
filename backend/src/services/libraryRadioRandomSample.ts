import type { Prisma } from "@prisma/client";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import type { RadioSelectionClient } from "./libraryRadioGenreCandidates";

/**
 * Sample up to `take` matching track ids. It starts at a random position in the
 * indexed random key and wraps once, so repeated samples differ.
 */
export async function sampleTrackIds(
    client: RadioSelectionClient,
    where: Prisma.TrackWhereInput,
    take: number,
): Promise<string[]> {
    const pivot = Math.random();
    const page = (random: Prisma.FloatFilter, size: number) =>
        client.track.findMany({
            where: { ...where, random },
            orderBy: { random: "asc" },
            select: { id: true },
            take: size,
        });
    const rows = await page({ gte: pivot }, take);
    if (rows.length < take) {
        rows.push(...(await page({ lt: pivot }, take - rows.length)));
    }
    return rows.map((row) => row.id);
}

/**
 * Sample visible tracks for a radio pool. `extra` narrows the pool and cannot
 * replace the visibility filters. The ids are in sample-key order, which is the
 * same for every pool, so shuffle them where the order reaches a listener.
 */
export function sampleRadioPoolIds(
    client: RadioSelectionClient,
    take: number,
    extra: Prisma.TrackWhereInput = {},
): Promise<string[]> {
    return sampleTrackIds(
        client,
        { AND: [TRACK_VISIBLE_WHERE, TRACK_BROWSE_WHERE, extra] },
        take,
    );
}
