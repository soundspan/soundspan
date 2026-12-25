import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { describeRelease } from "../../features/releases/releaseText";

afterEach(() => mock.timers.reset());

/** Set the clock to a local time, because a release day has no time zone. */
const setClock = (hours: number) =>
    mock.timers.enable({
        apis: ["Date"],
        now: new Date(2026, 4, 10, hours, 30),
    });

test("names the day in the listener's calendar at any hour", () => {
    for (const hours of [0, 12, 23]) {
        setClock(hours);
        const day = (releaseDate: string) =>
            describeRelease({ type: null, releaseDate, status: "upcoming" });
        assert.equal(day("2026-05-10"), "Today");
        assert.equal(day("2026-05-09"), "Yesterday");
        assert.equal(day("2026-05-07"), "3 days ago");
        assert.equal(day("2026-05-11"), "Tomorrow");
        assert.equal(day("2026-03-02"), "Mar 2");
        // Lidarr sends midnight UTC with the day.
        assert.equal(day("2026-05-10T00:00:00Z"), "Today");
        mock.timers.reset();
    }
});

test("counts calendar days when the clock changes", () => {
    const { TZ } = process.env;
    process.env.TZ = "America/Los_Angeles";
    try {
        // November 1 has 25 hours there, and March 8 has 23.
        for (const [month, day] of [
            [10, 1],
            [2, 8],
        ]) {
            mock.timers.enable({
                apis: ["Date"],
                now: new Date(2026, month, day, 23, 30),
            });
            const text = (date: Date) =>
                describeRelease({
                    type: null,
                    status: "upcoming",
                    releaseDate: [
                        date.getFullYear(),
                        String(date.getMonth() + 1).padStart(2, "0"),
                        String(date.getDate()).padStart(2, "0"),
                    ].join("-"),
                });
            assert.equal(text(new Date(2026, month, day)), "Today");
            assert.equal(text(new Date(2026, month, day + 1)), "Tomorrow");
            assert.equal(text(new Date(2026, month, day - 1)), "Yesterday");
            mock.timers.reset();
        }
    } finally {
        if (TZ === undefined) delete process.env.TZ;
        else process.env.TZ = TZ;
    }
});

test("puts the type before the day", () => {
    setClock(12);
    assert.equal(
        describeRelease({
            type: "EP",
            releaseDate: "2026-05-09",
            status: "released",
        }),
        "EP • Yesterday",
    );
});

test("never calls a release that is out a coming one", () => {
    // Evening in New York is the next day in UTC.
    setClock(20);
    const release = { type: "EP", releaseDate: "2026-05-11" };
    assert.equal(
        describeRelease({ ...release, status: "released" }),
        "EP • Today",
    );
    assert.equal(
        describeRelease({ ...release, status: "upcoming" }),
        "EP • Tomorrow",
    );
});
