/**
 * Stand-in for `libraryRadioRandomSample`. It reads each pool with one query,
 * so that a suite can give one `track.findMany` result for each pool. The real
 * sampler runs in `tests-integration/randomPoolsPostgres.integration.test.ts`.
 */
import type { Prisma } from "@prisma/client";

interface TrackClient {
    track: {
        findMany: (query: Prisma.TrackFindManyArgs) => Promise<unknown[]>;
    };
}
type SampleQuery = Prisma.TrackFindManyArgs & {
    take: number;
    seedKey?: string;
};

/** Whether a filter asks for a genre that no song has. */
function matchesNothing(where: Prisma.TrackWhereInput = {}): boolean {
    const all = [where.AND ?? []].flat();
    return all.some(
        ({ id }) =>
            typeof id === "object" &&
            Array.isArray(id.in) &&
            id.in.length === 0,
    );
}

export async function sampleTracks(
    client: TrackClient,
    { seedKey: _seedKey, ...query }: SampleQuery,
): Promise<unknown[]> {
    return matchesNothing(query.where) ? [] : client.track.findMany(query);
}

export async function* walkTracksInSampleOrder(
    client: TrackClient,
    { seedKey: _seedKey, ...query }: SampleQuery,
): AsyncGenerator<unknown[], void, void> {
    let rows: unknown[];
    do {
        rows = await client.track.findMany(query);
        if (rows.length > 0) yield rows;
    } while (rows.length === query.take);
}
