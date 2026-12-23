import {
    assessDataQuality,
    countPlayedLibraryRecordings,
    countSources,
    selectDiscoveries,
} from "../listeningInsights";
import { groupRecordings } from "../recordingGroups";
import { rankRecordings } from "../recordingRanking";
import { byKey, copy, played } from "./fixtures";

const january = (from: number, to: number) => ({
    start: new Date(Date.UTC(2026, 0, from)),
    end: new Date(Date.UTC(2026, 0, to)),
});

describe("sources and data quality", () => {
    const copies = byKey(
        copy("local"),
        copy("peer", { source: "peer" }),
        copy("tidal", { source: "tidal", library: null }),
        copy("gone", { source: "unknown", isStored: false, library: null }),
        copy("nameless", {
            source: "youtube",
            isStored: false,
            title: null,
            library: null,
        }),
    );
    const plays = [
        played("local", 1),
        played("peer", 2),
        played("tidal", 4),
        played("gone", 8),
        played("nameless", 16),
    ];
    const unidentified = [{ source: "unknown", plays: 32 } as const];

    it("puts every play in one source", () => {
        expect(countSources(copies, plays, unidentified)).toEqual({
            local: 1,
            peer: 2,
            tidal: 4,
            youtube: 16,
            unknown: 40,
        });
    });

    it("separates plays that a snapshot still names", () => {
        expect(assessDataQuality(copies, plays, unidentified)).toEqual({
            playsWithoutRecording: 56,
            playsNamedBySnapshot: 8,
        });
    });
});

describe("selectDiscoveries", () => {
    const copies = [
        copy("known", { audioHash: "h" }),
        copy("alternate", { audioHash: "h" }),
        copy("found"),
    ];
    const groupOf = groupRecordings(copies, []);
    const recordings = rankRecordings(
        byKey(...copies),
        [played("alternate", 5, 12), played("found", 1, 12)],
        groupOf,
    );
    const allPlays = [
        played("known", 1, 2),
        played("alternate", 5, 12, 11),
        played("found", 1, 12),
    ];
    const discover = (from: number, to: number) =>
        selectDiscoveries(recordings, allPlays, groupOf, january(from, to)).map(
            ({ key }) => key,
        );

    it("ignores a recording that another copy introduced earlier", () => {
        expect(discover(10, 20)).toEqual(["found"]);
    });

    it("includes the start of the period and excludes its end", () => {
        expect(discover(12, 13)).toEqual(["found"]);
        expect(discover(11, 12)).toEqual([]);
        expect(discover(2, 12)).toEqual(["alternate"]);
    });

    it("counts every recording for all time", () => {
        expect(
            selectDiscoveries(recordings, allPlays, groupOf, {
                start: null,
                end: null,
            }),
        ).toHaveLength(2);
    });
});

describe("countPlayedLibraryRecordings", () => {
    it("counts a hidden peer copy as the copy the library shows", () => {
        const hidden = { isVisible: true, isDeduplicated: true };
        const copies = byKey(
            copy("local"),
            copy("peer", { dedupOfKey: "local", library: hidden }),
            copy("unplayed"),
        );
        const plays = [played("local", 1), played("peer", 1)];
        expect(countPlayedLibraryRecordings(copies, plays)).toBe(1);
        expect(countPlayedLibraryRecordings(copies, [plays[1]])).toBe(1);
    });

    it("leaves out removed, provider and deleted tracks", () => {
        const copies = byKey(
            copy("removed", {
                library: { isVisible: false, isDeduplicated: false },
            }),
            copy("tidal", { source: "tidal", library: null }),
        );
        const plays = [
            played("removed", 1),
            played("tidal", 1),
            played("deleted", 1),
        ];
        expect(countPlayedLibraryRecordings(copies, plays)).toBe(0);
    });
});
