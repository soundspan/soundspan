import type {
    ListeningStatistics,
    PlaySource,
    RollingStatisticsPeriod,
} from "@/lib/api/plays";

export const PERIOD_OPTIONS: ReadonlyArray<{
    value: RollingStatisticsPeriod;
    label: string;
}> = [
    { value: "30d", label: "30 days" },
    { value: "90d", label: "90 days" },
    { value: "365d", label: "365 days" },
    { value: "all", label: "All time" },
];

const SOURCE_LABELS: ReadonlyArray<readonly [PlaySource, string]> = [
    ["local", "Your library"],
    ["peer", "Connected servers"],
    ["tidal", "TIDAL"],
    ["youtube", "YouTube Music"],
    ["unknown", "Unknown (deleted library tracks)"],
];

/** One labeled value of a chart. */
export interface ChartDatum {
    key: string;
    label: string;
    value: number;
}

/** "1 play", "1,234 plays". */
export function countLabel(count: number, noun: string): string {
    return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

/** Formats a local day or month without shifting it to another time zone. */
export function formatBucketLabel(
    label: string,
    unit: ListeningStatistics["trend"]["unit"],
    locale?: string,
): string {
    const [year, month, day = 1] = label.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString(locale, {
        timeZone: "UTC",
        year: "numeric",
        month: "short",
        ...(unit === "day" ? { day: "numeric" } : {}),
    });
}

/** Turns the trend into chart columns. */
export function trendData(
    { unit, buckets }: ListeningStatistics["trend"],
    locale?: string,
): ChartDatum[] {
    return buckets.map(({ label, plays }) => ({
        key: label,
        label: formatBucketLabel(label, unit, locale),
        value: plays,
    }));
}

/** Lists the sources that have plays, in a fixed order. */
export function sourceData(
    sources: ListeningStatistics["sources"],
): ChartDatum[] {
    return SOURCE_LABELS.map(([key, label]) => ({
        key,
        label,
        value: sources[key],
    })).filter(({ value }) => value > 0);
}

/** The largest value, or null when every value is zero. Ties keep the first. */
export function peakDatum(data: readonly ChartDatum[]): ChartDatum | null {
    const peak = data.reduce<ChartDatum | null>(
        (best, datum) => (best && best.value >= datum.value ? best : datum),
        null,
    );
    return peak && peak.value > 0 ? peak : null;
}

/** Bar length from a zero baseline, in percent of the largest value. */
export function barPercent(value: number, max: number): number {
    return max > 0 ? (value / max) * 100 : 0;
}

/** Share for people: "0%", "less than 1%", "42%". Only a full share is 100%. */
export function shareLabel(part: number, whole: number): string {
    if (part <= 0 || whole <= 0) return "0%";
    const percent = (part / whole) * 100;
    if (percent < 1) return "less than 1%";
    return `${part < whole ? Math.min(99, Math.round(percent)) : 100}%`;
}

const UNPLAYABLE_LABELS: Readonly<Record<string, string>> = {
    track_removed: "Removed from the library",
    peer_offline: "Server offline",
    provider_disconnected: "Service not connected",
    recording_deleted: "Not stored any more",
};

/** Short text in place of a play control. */
export function unplayableLabel(reason: string | null): string {
    return UNPLAYABLE_LABELS[reason ?? ""] ?? "Unavailable";
}
