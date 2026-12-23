import { resolveStatisticsPeriod } from "../statisticsPeriod";
import { createZoneCalendar, daySpan, resolveTimezone } from "../zoneCalendar";

const HOUR_MS = 60 * 60 * 1000;

const startOf = (timezone: string, day: string) =>
    createZoneCalendar(timezone).startOf(day).toISOString();

describe("resolveTimezone", () => {
    it.each([
        ["Europe/Paris", "Europe/Paris"],
        ["UTC", "UTC"],
        ["Asia/Calcutta", "Asia/Kolkata"],
        ["Asia/Kolkata", "Asia/Kolkata"],
        ["US/Pacific", "America/Los_Angeles"],
    ])("resolves %s to %s", (value, expected) => {
        expect(resolveTimezone(value)).toBe(expected);
    });

    it.each(["", "Mars/Olympus", "+05:30", "-08:00", "GMT+5", "'; DROP"])(
        "rejects %j",
        (value) => expect(resolveTimezone(value)).toBeNull(),
    );
});

describe("zone calendar", () => {
    it.each([
        // Clocks change at 02:00 or 03:00 local time.
        ["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z"],
        ["America/New_York", "2026-03-09", "2026-03-09T04:00:00.000Z"],
        ["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z"],
        ["America/New_York", "2026-11-02", "2026-11-02T05:00:00.000Z"],
        // Midnight is skipped, so the day starts at 01:00.
        ["Africa/Cairo", "2024-04-26", "2024-04-25T22:00:00.000Z"],
        // 23:00 to 24:00 repeats on the day before.
        ["Africa/Cairo", "2024-11-01", "2024-10-31T22:00:00.000Z"],
        // 00:00 to 01:00 repeats on the same day.
        ["America/Havana", "2026-11-01", "2026-11-01T04:00:00.000Z"],
        ["Asia/Kolkata", "2026-01-01", "2025-12-31T18:30:00.000Z"],
    ])("starts %s %s at %s", (timezone, day, expected) => {
        expect(startOf(timezone, day)).toBe(expected);
    });

    it("skips a local day that never happened", () => {
        const calendar = createZoneCalendar("Pacific/Apia");
        expect(calendar.startOf("2011-12-30")).toEqual(
            calendar.startOf("2011-12-31"),
        );
    });

    it("assigns every start to its own day and the instant before to an earlier one", () => {
        for (const timezone of ["America/New_York", "Africa/Cairo"]) {
            const calendar = createZoneCalendar(timezone);
            for (let index = 0; index < 366; index += 1) {
                const day = new Date(Date.UTC(2024, 0, 1 + index))
                    .toISOString()
                    .slice(0, 10);
                const start = calendar.startOf(day);
                expect(calendar.dayOf(start)).toBe(day);
                const before = new Date(start.getTime() - 1);
                expect(calendar.dayOf(before) < day).toBe(true);
            }
        }
    });
});

describe("resolveStatisticsPeriod", () => {
    const newYork = createZoneCalendar("America/New_York");
    // 2026-03-10 21:30 in New York, already 2026-03-11 in UTC.
    const now = new Date("2026-03-11T01:30:00.000Z");

    it("covers today and the 29 local days before it", () => {
        expect(
            resolveStatisticsPeriod({ period: "30d" }, newYork, now),
        ).toEqual({
            start: new Date("2026-02-09T05:00:00.000Z"),
            end: new Date("2026-03-11T04:00:00.000Z"),
            firstDay: "2026-02-09",
            lastDay: "2026-03-10",
        });
    });

    it.each([
        ["spring", "2026-03-20T12:00:00.000Z", 30 * 24 - 1],
        ["autumn", "2026-11-10T12:00:00.000Z", 30 * 24 + 1],
        ["no", "2026-07-10T12:00:00.000Z", 30 * 24],
    ])("spans 30 local days across %s clock change", (_name, at, hours) => {
        const { start, end } = resolveStatisticsPeriod(
            { period: "30d" },
            newYork,
            new Date(at),
        );
        expect((end!.getTime() - start!.getTime()) / HOUR_MS).toBe(hours);
    });

    it.each([
        ["90d", 90],
        ["365d", 365],
    ] as const)("counts %s as %i local days", (period, days) => {
        const { firstDay, lastDay } = resolveStatisticsPeriod(
            { period },
            newYork,
            now,
        );
        expect(daySpan(firstDay!, lastDay!)).toBe(days);
    });

    it("bounds a past year by local midnights", () => {
        const { start, end } = resolveStatisticsPeriod(
            { period: "year", year: 2025 },
            createZoneCalendar("Asia/Tokyo"),
            now,
        );
        expect(start).toEqual(new Date("2024-12-31T15:00:00.000Z"));
        expect(end).toEqual(new Date("2025-12-31T15:00:00.000Z"));
    });

    it("ends the current year with today", () => {
        expect(
            resolveStatisticsPeriod(
                { period: "year", year: 2026 },
                newYork,
                now,
            ),
        ).toMatchObject({ firstDay: "2026-01-01", lastDay: "2026-03-10" });
    });

    it("leaves all time unbounded", () => {
        expect(
            resolveStatisticsPeriod({ period: "all" }, newYork, now),
        ).toEqual({ start: null, end: null, firstDay: null, lastDay: null });
    });
});
