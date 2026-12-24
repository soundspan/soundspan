import {
    decideBookmarkDelete,
    decideBookmarkSave,
    decideSubmittedListen,
    finishLine,
    isReachable,
    type EpisodeProgressState,
    type StoredEpisodeProgress,
} from "../podcastBookmarkPolicy";

const now = new Date("2026-01-01T12:00:00.000Z");
const HOUR = 3_600;
const HOUR_LINE = 3_024; // 16% of an hour is less than ten minutes.

function state(
    stored: (Partial<StoredEpisodeProgress> & { ago?: number }) | null,
    feedDuration = HOUR,
): EpisodeProgressState {
    if (!stored) return { stored, feedDuration, now };
    const { ago = 0, ...fields } = stored;
    return {
        stored: {
            currentTime: 0,
            duration: HOUR,
            isFinished: false,
            lastPlayedAt: new Date(now.getTime() - ago * 1000),
            ...fields,
        },
        feedDuration,
        now,
    };
}

const none = { kind: "none" };
const finished = {
    kind: "write",
    currentTime: HOUR,
    duration: HOUR,
    isFinished: true,
};
const saved = (currentTime: number, duration = HOUR) => ({
    kind: "write",
    currentTime,
    duration,
    isFinished: false,
});

describe("finishLine", () => {
    it.each([
        [HOUR, HOUR_LINE],
        [3_750, 3_150],
        [7_200, 6_600],
        [0, null],
        [-1, null],
        [Number.NaN, null],
    ])("places the line of a %d s episode at %d", (duration, line) => {
        expect(finishLine(duration)).toBe(line);
    });
});

describe("isReachable", () => {
    it.each([
        [0, 30, 10, true],
        [0, 30.1, 10, false],
        [3_008.997, 3_024, 5.001, true],
        [3_008.996, 3_024, 5.001, false],
        [3_008.997, 3_024, 5, false],
        [50, 40, 0, true],
        [50, 40, -1, false],
    ])("from %d to %d in %d s is %s", (from, to, elapsed, expected) => {
        expect(isReachable(from, to, elapsed)).toBe(expected);
    });
});

describe("decideBookmarkSave", () => {
    it("creates a position with the feed duration", () => {
        expect(decideBookmarkSave(state(null), 42)).toEqual(saved(42));
        expect(decideBookmarkSave(state(null, 0), 42)).toEqual(saved(42, 0));
    });

    it("keeps a known duration and fills a missing one", () => {
        const known = state({ currentTime: 10, duration: 3_000 });
        expect(decideBookmarkSave(known, 42)).toEqual(saved(42, 3_000));
        const missing = state({ currentTime: 10, duration: 0 });
        expect(decideBookmarkSave(missing, 42)).toEqual(saved(42));
    });

    it("lets the last save win, forwards and backwards, without finishing", () => {
        const middle = state({ currentTime: 1_800 });
        expect(decideBookmarkSave(middle, 900)).toEqual(saved(900));
        expect(decideBookmarkSave(middle, 3_599)).toEqual(saved(3_599));
    });

    it.each([
        [120.001, 119.999, none],
        [120, 0, saved(0)],
        [121, 120, saved(120)],
        [1_800, 0, none],
        [1_800, 15, none],
    ])("guards %d against a restart at %d", (currentTime, position, change) => {
        expect(decideBookmarkSave(state({ currentTime }), position)).toEqual(
            change,
        );
    });

    it.each([
        ["reachable since the finish", 10, 30, saved(30)],
        ["not yet reachable", 10, 30.1, none],
        ["at the start", 1_000, 0, none],
        ["just before the finish line", 10_000, 3_023, saved(3_023)],
        ["on the finish line", 10_000, HOUR_LINE, none],
        ["saved before the finish by another clock", -5, 10, none],
    ])(
        "treats a save on a finished episode %s",
        (_label, ago, position, change) => {
            const done = state({ currentTime: HOUR, isFinished: true, ago });
            expect(decideBookmarkSave(done, position)).toEqual(change);
        },
    );

    it("reopens an episode of unknown length by elapsed time only", () => {
        const done = state({ duration: 0, isFinished: true, ago: 100 }, 0);
        expect(decideBookmarkSave(done, 300)).toEqual(saved(300, 0));
        expect(decideBookmarkSave(done, 301)).toEqual(none);
    });
});

describe("decideBookmarkDelete", () => {
    it.each([null, { isFinished: true, currentTime: HOUR }])(
        "changes nothing for %j",
        (stored) => {
            expect(decideBookmarkDelete(state(stored))).toEqual(none);
        },
    );

    it.each([
        ["on the line", HOUR_LINE, 0, finished],
        ["past the line despite clock skew", 3_100, -60, finished],
        ["within reach of the line", 2_724, 100, finished],
        ["just out of reach", 2_723, 100, { kind: "clear" }],
        ["before the line with clock skew", 3_023, -1, { kind: "clear" }],
        ["left long ago", 60, 86_400, finished],
    ])("handles a position %s", (_label, currentTime, ago, change) => {
        expect(decideBookmarkDelete(state({ currentTime, ago }))).toEqual(
            change,
        );
    });

    it("uses the feed duration when the saved one is missing", () => {
        const stored = { currentTime: 3_100, duration: 0 };
        expect(decideBookmarkDelete(state(stored))).toEqual(finished);
    });

    it("finishes at the saved position when no duration is known", () => {
        const stored = { currentTime: 70, duration: 0 };
        expect(decideBookmarkDelete(state(stored, 0))).toEqual({
            kind: "write",
            currentTime: 70,
            duration: 0,
            isFinished: true,
        });
    });
});

describe("decideSubmittedListen", () => {
    it.each([
        ["no saved position", null, none],
        ["a finished episode", { isFinished: true, currentTime: HOUR }, none],
        ["a position on the line", { currentTime: HOUR_LINE }, finished],
        ["a position before the line", { currentTime: 3_023 }, none],
        [
            "a line that was only reachable",
            { currentTime: 1_800, ago: 86_400 },
            none,
        ],
    ])("handles %s", (_label, stored, change) => {
        expect(decideSubmittedListen(state(stored))).toEqual(change);
    });

    it("changes nothing when no duration is known", () => {
        const stored = { currentTime: 70, duration: 0 };
        expect(decideSubmittedListen(state(stored, 0))).toEqual(none);
    });
});

describe("a finish line that floating point misses", () => {
    const duration = 1_804;
    const complete = { ...finished, currentTime: duration, duration };
    const at = (position: number, change = {}) =>
        state({ currentTime: position, duration, ...change }, duration);

    it("lies on a whole millisecond", () => {
        expect(finishLine(duration)).toBe(1_515.36);
    });

    it.each([
        ["one millisecond before", 1_515.359, false],
        ["exactly on", 1_515.36, true],
        ["one millisecond after", 1_515.361, true],
    ])("decides a position %s the line", (_label, position, reached) => {
        expect(decideSubmittedListen(at(position))).toEqual(
            reached ? complete : none,
        );
        expect(decideBookmarkDelete(at(position))).toEqual(
            reached ? complete : { kind: "clear" },
        );
        const done = at(duration, { isFinished: true, ago: 10_000 });
        expect(decideBookmarkSave(done, position)).toEqual(
            reached ? none : saved(position, duration),
        );
    });
});
