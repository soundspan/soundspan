import { createHash } from "node:crypto";
import type { Prisma, Track } from "@prisma/client";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import type { RadioSelectionClient } from "./libraryRadioGenreCandidates";

/**
 * A track query that leaves the order and the position to the sampler. With a
 * seed key, the sample stays the same until the matching tracks change.
 */
type TrackSampleQuery = Pick<
    Prisma.TrackFindManyArgs,
    "where" | "select" | "include"
> & { take: number; seedKey?: string };

/**
 * The position in the random key where a sample starts. The same seed key
 * always gives the same position. A hash spreads keys that differ in one
 * character, such as two days, over the whole range.
 */
function sampleStart(seedKey?: string): number {
    if (seedKey === undefined) return Math.random();
    const digest = createHash("sha256").update(seedKey).digest();
    return digest.readUInt32BE(0) / 2 ** 32;
}

/**
 * Sample up to `take` matching tracks. It starts at a random position in the
 * indexed random key and wraps once, so repeated samples differ without a seed
 * key. The tracks are in sample-key order, so shuffle them where the order
 * reaches a listener.
 */
export async function sampleTracks<T extends TrackSampleQuery>(
    client: RadioSelectionClient,
    { seedKey, ...query }: T,
): Promise<Prisma.TrackGetPayload<T>[]> {
    const start = sampleStart(seedKey);
    const page = async (random: Prisma.FloatFilter, take: number) =>
        (await client.track.findMany({
            ...query,
            where: { ...query.where, random },
            orderBy: { random: "asc" },
            take,
        })) as Prisma.TrackGetPayload<T>[];
    const rows = await page({ gte: start }, query.take);
    if (rows.length < query.take) {
        rows.push(...(await page({ lt: start }, query.take - rows.length)));
    }
    return rows;
}

/**
 * Walk all matching tracks once in pages of `take`, from the same start and in
 * the same order as `sampleTracks`. Use it when the caller must filter rows in
 * memory, and stop the loop when there are enough.
 */
export async function* walkTracksInSampleOrder<
    T extends Omit<TrackSampleQuery, "select">,
>(
    client: RadioSelectionClient,
    { seedKey, ...query }: T,
): AsyncGenerator<Prisma.TrackGetPayload<T>[], void, void> {
    const start = sampleStart(seedKey);
    for (const range of [{ gte: start }, { lt: start }]) {
        let random: Prisma.FloatFilter | undefined = range;
        while (random) {
            const rows: Track[] = await client.track.findMany({
                ...query,
                where: { ...query.where, random },
                orderBy: { random: "asc" },
            });
            if (rows.length > 0) yield rows as Prisma.TrackGetPayload<T>[];
            // A range on the key uses its index. A Prisma cursor reads the
            // pages before it again.
            random =
                rows.length < query.take
                    ? undefined
                    : { lt: range.lt, gt: rows[rows.length - 1].random };
        }
    }
}

/** Sample up to `take` matching track ids, as `sampleTracks` does. */
export async function sampleTrackIds(
    client: RadioSelectionClient,
    where: Prisma.TrackWhereInput,
    take: number,
): Promise<string[]> {
    const rows = await sampleTracks(client, {
        where,
        select: { id: true },
        take,
    });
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
