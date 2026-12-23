import { groupRecordings } from "../recordingGroups";
import { rankAlbums, rankArtists, rankRecordings } from "../recordingRanking";
import type { CopyPlays, RecordingCopy } from "../recordingCopy";
import { byKey, copy, played } from "./fixtures";

function rank(
    copies: RecordingCopy[],
    plays: CopyPlays[],
    mappedKeys: string[][] = [],
) {
    return rankRecordings(
        byKey(...copies),
        plays,
        groupRecordings(copies, mappedKeys),
    );
}

const summary = (items: ReturnType<typeof rank>) =>
    items.map((item) => [item.key, item.copy.key, item.plays]);

describe("groupRecordings", () => {
    it("joins copies through every verified link", () => {
        const groupOf = groupRecordings(
            [
                copy("peer", { dedupOfKey: "local" }),
                copy("local", { recordingMbid: "mbid" }),
                copy("reissue", { recordingMbid: "mbid", audioHash: "hash" }),
                copy("same-file", { audioHash: "hash" }),
                copy("tidal"),
                copy("other"),
            ],
            [["same-file", "tidal", "youtube"]],
        );
        const group = groupOf("local");
        for (const key of [
            "peer",
            "reissue",
            "same-file",
            "tidal",
            "youtube",
        ]) {
            expect(groupOf(key)).toBe(group);
        }
        expect(groupOf("other")).not.toBe(group);
    });

    it("keeps copies apart that share only a title", () => {
        const groupOf = groupRecordings(
            [
                copy("studio", { title: "Song" }),
                copy("live", { title: "Song" }),
            ],
            [],
        );
        expect(groupOf("studio")).not.toBe(groupOf("live"));
    });

    it("handles a long chain of links", () => {
        const copies = Array.from({ length: 20_000 }, (_unused, index) =>
            copy(`c${index}`, { dedupOfKey: `c${index + 1}` }),
        );
        const groupOf = groupRecordings(copies, []);
        expect(groupOf("c0")).toBe(groupOf("c20000"));
    });
});

describe("rankRecordings", () => {
    it("ranks after grouping", () => {
        const ranked = rank(
            [
                copy("a1", { recordingMbid: "a" }),
                copy("a2", { recordingMbid: "a" }),
                copy("b"),
            ],
            [played("a1", 3), played("a2", 4), played("b", 5)],
        );
        expect(summary(ranked)).toEqual([
            ["a1", "a2", 7],
            ["b", "b", 5],
        ]);
    });

    it("breaks ties by the latest play, then by key", () => {
        const ranked = rank(
            [copy("c"), copy("b"), copy("a"), copy("late")],
            [
                played("c", 2, 5),
                played("b", 2, 5),
                played("a", 2, 4),
                played("late", 2, 6),
            ],
        );
        expect(ranked.map(({ key }) => key)).toEqual(["late", "b", "c", "a"]);
    });

    it("represents a recording by its most played playable copy", () => {
        const ranked = rank(
            [
                copy("removed", {
                    audioHash: "h",
                    unplayableReason: "track_removed",
                }),
                copy("less", { audioHash: "h" }),
                copy("more", { audioHash: "h" }),
            ],
            [played("removed", 9), played("less", 1), played("more", 2)],
        );
        expect(summary(ranked)).toEqual([["less", "more", 12]]);
    });

    it("falls back to the most played copy when none can be played", () => {
        const offline = {
            audioHash: "h",
            unplayableReason: "peer_offline",
        } as const;
        const ranked = rank(
            [copy("one", offline), copy("two", offline)],
            [played("one", 1), played("two", 2)],
        );
        expect(ranked[0].copy.key).toBe("two");
    });

    it("lets a linked library copy stand in for an offline peer copy", () => {
        const ranked = rank(
            [
                copy("peer", {
                    dedupOfKey: "local",
                    unplayableReason: "peer_offline",
                }),
                copy("local"),
            ],
            [played("peer", 3)],
        );
        expect(summary(ranked)).toEqual([["peer", "local", 3]]);
    });

    it("ignores copies without plays in the period", () => {
        const ranked = rank([copy("old"), copy("new")], [played("new", 1)]);
        expect(ranked.map(({ key }) => key)).toEqual(["new"]);
    });
});

describe("rankArtists and rankAlbums", () => {
    const local = copy("local", {
        artist: { id: "artist-1", name: "Björk" },
        album: { id: "album-1", title: "Debut", coverArt: "cover" },
    });
    const tidal = copy("tidal", {
        source: "tidal",
        library: null,
        artist: { id: null, name: "Bjork" },
        album: { id: null, title: "debut", coverArt: null },
    });

    it("adds up sources under one name and keeps the library link", () => {
        const recordings = rank(
            [local, tidal],
            [played("local", 1, 9), played("tidal", 2, 3)],
        );
        expect(rankArtists(recordings)).toEqual([
            {
                key: "bjork",
                name: "Bjork",
                artistId: "artist-1",
                plays: 3,
                lastPlayedAt: new Date("2026-01-09T00:00:00.000Z"),
            },
        ]);
        expect(rankAlbums(recordings)).toEqual([
            expect.objectContaining({
                title: "debut",
                albumId: "album-1",
                coverArt: "cover",
                plays: 3,
            }),
        ]);
    });

    it("keeps same-titled albums of different artists apart", () => {
        const recordings = rank(
            [
                copy("a", {
                    artist: { id: null, name: "A" },
                    album: { id: "1", title: "Greatest Hits", coverArt: null },
                }),
                copy("b", {
                    artist: { id: null, name: "B" },
                    album: { id: "2", title: "Greatest Hits", coverArt: null },
                }),
            ],
            [played("a", 1), played("b", 1)],
        );
        expect(rankAlbums(recordings)).toHaveLength(2);
    });

    it("leaves out recordings without a known artist or album", () => {
        const recordings = rank(
            [copy("gone", { artist: null, album: null, title: null })],
            [played("gone", 4)],
        );
        expect(recordings).toHaveLength(1);
        expect(rankArtists(recordings)).toEqual([]);
        expect(rankAlbums(recordings)).toEqual([]);
    });
});
