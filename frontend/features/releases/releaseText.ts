import type { ReleaseItem } from "@/lib/api/recommendations";
import { formatRelativeDate } from "@/utils/formatTime";

/**
 * Read the release day in the listener's own calendar. The day has no time
 * zone, so `2026-05-10` is May 10 everywhere.
 */
export function parseReleaseDay(releaseDate: string): Date {
    const [year, month, day] = releaseDate.slice(0, 10).split("-").map(Number);
    return new Date(year, month - 1, day);
}

/**
 * Say what a release is and when it came out, such as `EP • 3 days ago`. The
 * server counts days in UTC, so a release can be out while the listener's own
 * calendar still shows the day before.
 */
export function describeRelease({
    type,
    releaseDate,
    status,
}: Pick<ReleaseItem, "type" | "releaseDate" | "status">): string {
    const date = parseReleaseDay(releaseDate);
    const isAhead = status !== "upcoming" && date > new Date();
    const day = formatRelativeDate(isAhead ? new Date() : date);
    return type ? `${type} • ${day}` : day;
}
