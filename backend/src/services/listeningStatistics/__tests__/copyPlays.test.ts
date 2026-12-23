import { resolveCopyPlays } from "../copyPlays";
import { earliestPlay } from "../playTallies";
import { goneTally, played, storedTally } from "./fixtures";

const keys = {
    tidalKeys: new Map([["tidal-row", "tidal:42"]]),
    youtubeKeys: new Map([["youtube-row", "ytmusic:v"]]),
};

describe("resolveCopyPlays", () => {
    it.each([
        ["library", { trackId: "a" }, "library:a"],
        ["TIDAL", { trackTidalId: "tidal-row" }, "tidal:42"],
        ["YouTube Music", { trackYtMusicId: "youtube-row" }, "ytmusic:v"],
    ])("names plays of a stored %s row by its track key", (_name, row, key) => {
        const tallies = { stored: [storedTally(row, 3, 2, 5)], gone: [] };
        expect(resolveCopyPlays(keys, tallies)).toEqual({
            plays: [played(key, 3, 5, 2)],
            unidentified: [],
        });
    });

    it.each([
        ["before", goneTally("tidal:42", { source: "TIDAL" }, 2, 1, 3)],
        ["around", goneTally("tidal:42", { source: "TIDAL" }, 2, 1, 9)],
        ["within", goneTally("tidal:42", { source: "TIDAL" }, 2, 6, 7)],
    ])(
        "joins plays of a deleted row from %s its successor's plays",
        (_name, gone) => {
            const stored = storedTally({ trackTidalId: "tidal-row" }, 4, 5, 8);
            const { plays } = resolveCopyPlays(keys, {
                stored: [stored],
                gone: [gone],
            });
            const first = Math.min(+stored.firstPlayedAt, +gone.firstPlayedAt);
            const last = Math.max(+stored.lastPlayedAt, +gone.lastPlayedAt);
            expect(plays).toEqual([
                {
                    key: "tidal:42",
                    plays: 6,
                    firstPlayedAt: new Date(first),
                    lastPlayedAt: new Date(last),
                },
            ]);
        },
    );

    it("adds up a deleted track that was recorded under several titles", () => {
        const { plays } = resolveCopyPlays(keys, {
            stored: [],
            gone: [
                goneTally("library:x", { title: "Old" }, 1, 1),
                goneTally("library:x", { title: "New" }, 2, 4),
            ],
        });
        expect(plays).toEqual([played("library:x", 3, 4, 1)]);
    });

    it("keeps plays without a key apart, by source", () => {
        const { plays, unidentified } = resolveCopyPlays(keys, {
            stored: [],
            gone: [
                goneTally(null, {}, 5),
                goneTally(null, { source: "TIDAL" }, 1),
            ],
        });
        expect(plays).toEqual([]);
        expect(unidentified).toEqual([
            { source: "unknown", plays: 5 },
            { source: "tidal", plays: 1 },
        ]);
    });

    it.each([{ trackTidalId: "missing" }, { trackYtMusicId: "missing" }, {}])(
        "refuses plays of a row that was not loaded: %j",
        (row) => {
            const tallies = { stored: [storedTally(row)], gone: [] };
            expect(() => resolveCopyPlays(keys, tallies)).toThrow(
                "unknown track",
            );
        },
    );
});

describe("earliestPlay", () => {
    it("looks at stored and deleted tracks", () => {
        const stored = [storedTally({ trackId: "a" }, 1, 4)];
        expect(earliestPlay({ stored, gone: [] })).toEqual(
            stored[0].firstPlayedAt,
        );
        const gone = [goneTally("library:x", {}, 1, 2)];
        expect(earliestPlay({ stored, gone })).toEqual(gone[0].firstPlayedAt);
        expect(earliestPlay({ stored: [], gone: [] })).toBeNull();
    });
});
