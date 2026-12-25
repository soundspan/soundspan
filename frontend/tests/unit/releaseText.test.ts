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
            describeRelease({ type: null, releaseDate });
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

test("puts the type before the day", () => {
    setClock(12);
    assert.equal(
        describeRelease({ type: "EP", releaseDate: "2026-05-09" }),
        "EP • Yesterday",
    );
});
