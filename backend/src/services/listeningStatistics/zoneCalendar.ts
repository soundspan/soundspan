/**
 * zoneCalendar — pure calendar arithmetic in one IANA time zone.
 *
 * A local day is a `YYYY-MM-DD` string. Days start at the first instant that
 * carries their date, which is not always 00:00: some zones change their
 * clocks at midnight.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * ICU reports some zones under a retired name (Chrome sends `Asia/Calcutta`).
 * PostgreSQL servers built on split tzdata packages know only the current name.
 */
const CURRENT_ZONE_NAMES: Readonly<Record<string, string>> = {
    "Africa/Asmera": "Africa/Asmara",
    "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
    "America/Catamarca": "America/Argentina/Catamarca",
    "America/Coral_Harbour": "America/Atikokan",
    "America/Cordoba": "America/Argentina/Cordoba",
    "America/Godthab": "America/Nuuk",
    "America/Indianapolis": "America/Indiana/Indianapolis",
    "America/Jujuy": "America/Argentina/Jujuy",
    "America/Louisville": "America/Kentucky/Louisville",
    "America/Mendoza": "America/Argentina/Mendoza",
    "Asia/Calcutta": "Asia/Kolkata",
    "Asia/Katmandu": "Asia/Kathmandu",
    "Asia/Rangoon": "Asia/Yangon",
    "Asia/Saigon": "Asia/Ho_Chi_Minh",
    "Atlantic/Faeroe": "Atlantic/Faroe",
    "Europe/Kiev": "Europe/Kyiv",
    "Pacific/Enderbury": "Pacific/Kanton",
    "Pacific/Ponape": "Pacific/Pohnpei",
    "Pacific/Truk": "Pacific/Chuuk",
};

/**
 * Resolves an IANA zone name to its current spelling. Returns null for
 * unknown names and for UTC offsets, whose sign PostgreSQL reads the other
 * way round.
 */
export function resolveTimezone(value: string): string | null {
    if (!/^[A-Za-z]/.test(value)) return null;
    try {
        const { timeZone } = new Intl.DateTimeFormat("en-US", {
            timeZone: value,
        }).resolvedOptions();
        return CURRENT_ZONE_NAMES[timeZone] ?? timeZone;
    } catch {
        return null;
    }
}

function dayToUtcMs(day: string): number {
    const [year, month, date] = day.split("-").map(Number);
    return Date.UTC(year, month - 1, date);
}

/** Moves a local day by whole calendar days. */
export function addDays(day: string, days: number): string {
    return new Date(dayToUtcMs(day) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Counts the days from `first` to `last`, both included. */
export function daySpan(first: string, last: string): number {
    return Math.round((dayToUtcMs(last) - dayToUtcMs(first)) / DAY_MS) + 1;
}

/** Calendar of one time zone. */
export interface ZoneCalendar {
    /** The local day that contains an instant. */
    dayOf(instant: Date): string;
    /** The first instant of a local day. */
    startOf(day: string): Date;
}

/** Builds the calendar of a zone accepted by `resolveTimezone`. */
export function createZoneCalendar(timezone: string): ZoneCalendar {
    const format = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });

    const wallClockMs = (instantMs: number): number => {
        const parts = new Map(
            format
                .formatToParts(instantMs)
                .map(({ type, value }) => [type, Number(value)]),
        );
        const part = (type: Intl.DateTimeFormatPartTypes) =>
            parts.get(type) ?? 0;
        return Date.UTC(
            part("year"),
            part("month") - 1,
            part("day"),
            part("hour"),
            part("minute"),
            part("second"),
        );
    };
    const dayOf = (instant: Date): string =>
        new Date(wallClockMs(instant.getTime())).toISOString().slice(0, 10);

    const startOf = (day: string): Date => {
        const midnightMs = dayToUtcMs(day);
        // The offsets one day either side bracket any clock change at midnight.
        const candidates = [midnightMs - DAY_MS, midnightMs + DAY_MS]
            .map((probeMs) => midnightMs - (wallClockMs(probeMs) - probeMs))
            .sort((left, right) => left - right)
            .map((candidateMs) => new Date(candidateMs));
        // A candidate that still shows the previous day precedes the change.
        return (
            candidates.find((candidate) => dayOf(candidate) >= day) ??
            candidates[1]
        );
    };

    return { dayOf, startOf };
}
