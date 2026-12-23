import type { Prisma } from "@prisma/client";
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
