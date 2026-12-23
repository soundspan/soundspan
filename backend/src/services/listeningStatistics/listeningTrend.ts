import type { PlayCalendarDay } from "./playCalendarBuckets";
import type { StatisticsPeriod } from "./statisticsPeriod";
import { addDays, daySpan } from "./zoneCalendar";

const MAX_DAILY_BUCKETS = 90;

/** Plays in one local day (`YYYY-MM-DD`) or one local month (`YYYY-MM`). */
export interface TrendBucket {
    label: string;
    plays: number;
}

export interface ListeningTrend {
    unit: "day" | "month";
    buckets: TrendBucket[];
}

function nextMonth(month: string): string {
    const [year, index] = month.split("-").map(Number);
    return new Date(Date.UTC(year, index, 1)).toISOString().slice(0, 7);
}

function labelRange(
    first: string,
    last: string,
    next: (label: string) => string,
): string[] {
    const labels: string[] = [];
    for (let label = first; label <= last; label = next(label)) {
        labels.push(label);
    }
    return labels;
}

/**
 * Builds a zero-filled trend: one bucket per local day up to 90 days, else one
 * per local month. An unbounded period runs from the first play to today.
 * Clients can date plays in the future; those keep their own buckets, but the
 * gap before them is not filled, so one bad date cannot inflate the response.
 */
export function buildListeningTrend(
    period: StatisticsPeriod,
    days: readonly PlayCalendarDay[],
    today: string,
): ListeningTrend {
    const first = period.firstDay ?? days[0]?.day;
    if (!first) return { unit: "day", buckets: [] };
    const filledTo = period.lastDay ?? today;
    const lastPlayed = days.at(-1)?.day ?? filledTo;
    const last = lastPlayed > filledTo ? lastPlayed : filledTo;
    const daily = daySpan(first, last) <= MAX_DAILY_BUCKETS;

    const toLabel = (day: string) => (daily ? day : day.slice(0, -3));
    const labels = daily
        ? labelRange(first, filledTo, (day) => addDays(day, 1))
        : labelRange(toLabel(first), toLabel(filledTo), nextMonth);
    const plays = new Map(labels.map((label) => [label, 0]));
    for (const { day, plays: count } of days) {
        const label = toLabel(day);
        plays.set(label, (plays.get(label) ?? 0) + count);
    }
    return {
        unit: daily ? "day" : "month",
        buckets: [...plays].map(([label, count]) => ({ label, plays: count })),
    };
}
