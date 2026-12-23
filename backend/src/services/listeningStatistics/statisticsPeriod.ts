import { addDays, type ZoneCalendar } from "./zoneCalendar";

const ROLLING_DAYS = { "30d": 30, "90d": 90, "365d": 365 } as const;

/** Rolling periods, by their number of local days including today. */
export type RollingPeriod = keyof typeof ROLLING_DAYS;

/** The span of history that the listener asked about. */
export type StatisticsPeriodRequest =
    { period: RollingPeriod | "all" } | { period: "year"; year: number };

/** A validated request. `timezone` comes from `resolveTimezone`. */
export type StatisticsRequest = StatisticsPeriodRequest & { timezone: string };

/**
 * A half-open span between local midnights. An unbounded period has no
 * instants and no days.
 */
export interface StatisticsPeriod {
    start: Date | null;
    end: Date | null;
    firstDay: string | null;
    lastDay: string | null;
}

function boundedPeriod(
    calendar: ZoneCalendar,
    firstDay: string,
    lastDay: string,
): StatisticsPeriod {
    return {
        start: calendar.startOf(firstDay),
        end: calendar.startOf(addDays(lastDay, 1)),
        firstDay,
        lastDay,
    };
}

/**
 * Turns a request into local days and UTC instants. The current year ends
 * with today, so its trend shows no future months.
 */
export function resolveStatisticsPeriod(
    request: StatisticsPeriodRequest,
    calendar: ZoneCalendar,
    now: Date,
): StatisticsPeriod {
    if (request.period === "all") {
        return { start: null, end: null, firstDay: null, lastDay: null };
    }
    const today = calendar.dayOf(now);
    if (request.period === "year") {
        const yearEnd = `${request.year}-12-31`;
        return boundedPeriod(
            calendar,
            `${request.year}-01-01`,
            yearEnd < today ? yearEnd : today,
        );
    }
    const days = ROLLING_DAYS[request.period];
    return boundedPeriod(calendar, addDays(today, 1 - days), today);
}
