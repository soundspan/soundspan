/**
 * playCalendarBuckets — the only raw SQL over `Play`.
 *
 * Prisma cannot group by a local calendar day. This is the "Per-listener play
 * calendar buckets" class in AGENTS.md: one tagged query, always filtered by
 * the listener, that returns one row per day and never a play.
 */
import { Prisma } from "@prisma/client";
import type { StatisticsPeriod } from "./statisticsPeriod";

/** Plays on one local day. */
export interface PlayCalendarDay {
    day: string;
    plays: number;
}

/** Converts an instant to the zoneless UTC form that `playedAt` stores. */
function storedInstant(instant: Date): Prisma.Sql {
    return Prisma.sql`(${instant.toISOString()}::text::timestamptz AT TIME ZONE 'UTC')`;
}

/** Counts a listener's plays per local day, oldest first. */
export async function loadPlayCalendarDays(
    client: Pick<Prisma.TransactionClient, "$queryRaw">,
    userId: string,
    period: Pick<StatisticsPeriod, "start" | "end">,
    timezone: string,
): Promise<PlayCalendarDay[]> {
    const from = period.start
        ? Prisma.sql`AND "playedAt" >= ${storedInstant(period.start)}`
        : Prisma.empty;
    const to = period.end
        ? Prisma.sql`AND "playedAt" < ${storedInstant(period.end)}`
        : Prisma.empty;
    return client.$queryRaw<PlayCalendarDay[]>`
        SELECT to_char(bucket.day, 'YYYY-MM-DD') AS day, bucket.plays
        FROM (
            SELECT
                ("playedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timezone}::text)::date AS day,
                COUNT(*)::int AS plays
            FROM "Play"
            WHERE "userId" = ${userId} ${from} ${to}
            GROUP BY 1
        ) AS bucket
        ORDER BY bucket.day
    `;
}
