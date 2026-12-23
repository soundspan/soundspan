import type { ListenSource, Prisma } from "@prisma/client";
import type { StatisticsPeriod } from "./statisticsPeriod";

interface Tally {
    plays: number;
    firstPlayedAt: Date;
    lastPlayedAt: Date;
}

/** Plays of one stored track. Exactly one row id is set. */
export interface StoredTrackTally extends Tally {
    trackId: string | null;
    trackTidalId: string | null;
    trackYtMusicId: string | null;
}

/** Plays of one track whose row is gone, with the metadata they recorded. */
export interface GoneTrackTally extends Tally {
    source: ListenSource;
    trackKey: string | null;
    title: string | null;
    artist: string | null;
    album: string | null;
}

/** A listener's plays in one span, counted per track. */
export interface PlayTallies {
    stored: StoredTrackTally[];
    gone: GoneTrackTally[];
}

const GONE = {
    trackId: null,
    trackTidalId: null,
    trackYtMusicId: null,
} satisfies Prisma.PlayWhereInput;

const COUNTS = {
    _count: { _all: true },
    _min: { playedAt: true },
    _max: { playedAt: true },
} as const;

function toTally(row: {
    _count: { _all: number };
    _min: { playedAt: Date | null };
    _max: { playedAt: Date | null };
}): Tally {
    const { playedAt: firstPlayedAt } = row._min;
    const { playedAt: lastPlayedAt } = row._max;
    if (!firstPlayedAt || !lastPlayedAt) {
        throw new Error("A play group has no play time");
    }
    return { plays: row._count._all, firstPlayedAt, lastPlayedAt };
}

/** Finds the earliest play behind some tallies. */
export function earliestPlay({ stored, gone }: PlayTallies): Date | null {
    return [...stored, ...gone].reduce<Date | null>(
        (earliest, { firstPlayedAt }) =>
            earliest && earliest <= firstPlayedAt ? earliest : firstPlayedAt,
        null,
    );
}

/** Counts a listener's plays per track. Returns no single plays. */
export async function loadPlayTallies(
    client: Pick<Prisma.TransactionClient, "play">,
    userId: string,
    { start, end }: Pick<StatisticsPeriod, "start" | "end">,
): Promise<PlayTallies> {
    const where = {
        userId,
        playedAt: { gte: start ?? undefined, lt: end ?? undefined },
    } satisfies Prisma.PlayWhereInput;
    const stored = await client.play.groupBy({
        by: ["trackId", "trackTidalId", "trackYtMusicId"],
        where: { ...where, NOT: GONE },
        ...COUNTS,
    });
    const gone = await client.play.groupBy({
        by: [
            "source",
            "recordedTrackKey",
            "recordedTitle",
            "recordedArtist",
            "recordedAlbum",
        ],
        where: { ...where, ...GONE },
        ...COUNTS,
    });
    return {
        stored: stored.map((row) => ({
            trackId: row.trackId,
            trackTidalId: row.trackTidalId,
            trackYtMusicId: row.trackYtMusicId,
            ...toTally(row),
        })),
        gone: gone.map((row) => ({
            source: row.source,
            trackKey: row.recordedTrackKey,
            title: row.recordedTitle,
            artist: row.recordedArtist,
            album: row.recordedAlbum,
            ...toTally(row),
        })),
    };
}
