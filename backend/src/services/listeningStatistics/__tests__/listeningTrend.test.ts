import { buildListeningTrend } from "../listeningTrend";

const bounded = (firstDay: string, lastDay: string) => ({
    start: new Date(0),
    end: new Date(0),
    firstDay,
    lastDay,
});
const unbounded = { start: null, end: null, firstDay: null, lastDay: null };
const today = "2026-03-10";

describe("buildListeningTrend", () => {
    it("fills days without plays", () => {
        const trend = buildListeningTrend(
            bounded("2026-02-27", "2026-03-02"),
            [{ day: "2026-03-01", plays: 3 }],
            today,
        );
        expect(trend).toEqual({
            unit: "day",
            buckets: [
                { label: "2026-02-27", plays: 0 },
                { label: "2026-02-28", plays: 0 },
                { label: "2026-03-01", plays: 3 },
                { label: "2026-03-02", plays: 0 },
            ],
        });
    });

    it("uses days up to 90 days and months beyond", () => {
        const ninety = buildListeningTrend(
            bounded("2026-01-01", "2026-03-31"),
            [],
            today,
        );
        const more = buildListeningTrend(
            bounded("2026-01-01", "2026-04-01"),
            [],
            today,
        );
        expect([ninety.unit, ninety.buckets.length]).toEqual(["day", 90]);
        expect([more.unit, more.buckets.length]).toEqual(["month", 4]);
    });

    it("adds up months across a year boundary", () => {
        const { buckets } = buildListeningTrend(
            bounded("2025-11-15", "2026-02-20"),
            [
                { day: "2025-11-30", plays: 1 },
                { day: "2025-12-31", plays: 2 },
                { day: "2026-01-01", plays: 4 },
                { day: "2026-01-31", plays: 8 },
            ],
            today,
        );
        expect(buckets).toEqual([
            { label: "2025-11", plays: 1 },
            { label: "2025-12", plays: 2 },
            { label: "2026-01", plays: 12 },
            { label: "2026-02", plays: 0 },
        ]);
    });

    it("runs all time from the first play to today", () => {
        const { unit, buckets } = buildListeningTrend(
            unbounded,
            [{ day: "2026-03-08", plays: 1 }],
            today,
        );
        expect(unit).toBe("day");
        expect(buckets.map(({ plays }) => plays)).toEqual([1, 0, 0]);
    });

    it("does not fill the gap before a play dated in the far future", () => {
        const { buckets } = buildListeningTrend(
            unbounded,
            [
                { day: "2026-02-08", plays: 1 },
                { day: "9999-12-31", plays: 2 },
            ],
            today,
        );
        expect(buckets).toEqual([
            { label: "2026-02", plays: 1 },
            { label: "2026-03", plays: 0 },
            { label: "9999-12", plays: 2 },
        ]);
    });

    it("has no buckets for an empty history", () => {
        expect(buildListeningTrend(unbounded, [], today).buckets).toEqual([]);
    });
});
