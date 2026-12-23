import {
    collectWantedTracks,
    libraryTrackIds,
    linkedTrackIds,
    mappedProviderRowIds,
    missingTrackIds,
    recordingIdentities,
    toGoneCopies,
    toMappedKeys,
    toTidalCopies,
    toYoutubeCopies,
    type MappingRow,
} from "../catalogLinks";
import { access, byKey, copy, goneTally, storedTally } from "./fixtures";

function mapping(overrides: Partial<MappingRow> = {}): MappingRow {
    return {
        trackId: null,
        trackTidalId: null,
        trackYtMusicId: null,
        trackTidal: null,
        trackYtMusic: null,
        ...overrides,
    };
}

const full = mapping({
    trackId: "a",
    trackTidalId: "tidal-row",
    trackYtMusicId: "youtube-row",
    trackTidal: { tidalId: 42 },
    trackYtMusic: { videoId: "v" },
});

describe("collectWantedTracks", () => {
    it("asks for stored rows by row id and deleted ones by recorded id", () => {
        const wanted = collectWantedTracks({
            stored: [
                storedTally({ trackId: "a" }),
                storedTally({ trackTidalId: "tidal-row" }),
                storedTally({ trackYtMusicId: "youtube-row" }),
            ],
            gone: [
                goneTally("library:b"),
                goneTally("tidal:42", { source: "TIDAL" }),
                goneTally("ytmusic:v", { source: "YOUTUBE_MUSIC" }),
            ],
        });
        expect(wanted).toEqual({
            trackIds: new Set(["a", "b"]),
            tidalRowIds: new Set(["tidal-row"]),
            youtubeRowIds: new Set(["youtube-row"]),
            tidalTrackIds: new Set([42]),
            youtubeVideoIds: new Set(["v"]),
        });
    });

    it.each([null, "", "nonsense", "tidal:not-a-number", "tidal:99999999999"])(
        "asks for nothing on behalf of the track key %j",
        (key) => {
            const wanted = collectWantedTracks({
                stored: [],
                gone: [goneTally(key)],
            });
            expect(Object.values(wanted).every(({ size }) => size === 0)).toBe(
                true,
            );
        },
    );
});

describe("provider copies", () => {
    const names = { title: "Song", artist: "Artist", album: "Album" };

    it("keys copies by provider id and remembers their rows", () => {
        const tidal = toTidalCopies(
            [{ id: "tidal-row", tidalId: 42, ...names }],
            access({ tidal: true }),
        );
        const youtube = toYoutubeCopies(
            [{ id: "youtube-row", videoId: "v", ...names }],
            access({ tidal: true }),
        );
        expect(
            [...tidal, ...youtube].map(({ rowId, copy: entry }) => [
                rowId,
                entry.key,
                entry.source,
                entry.unplayableReason,
            ]),
        ).toEqual([
            ["tidal-row", "tidal:42", "tidal", null],
            ["youtube-row", "ytmusic:v", "youtube", "provider_disconnected"],
        ]);
    });
});

describe("mappings", () => {
    it.each([
        ["three tracks", full, ["library:a", "tidal:42", "ytmusic:v"]],
        [
            "a deleted library track",
            { ...full, trackId: null },
            ["tidal:42", "ytmusic:v"],
        ],
        ["one track", mapping({ trackId: "a" }), ["library:a"]],
        ["nothing", mapping(), []],
    ])("lists the keys of a mapping of %s", (_name, row, keys) => {
        expect(toMappedKeys(row)).toEqual(keys);
    });

    const none = { tidalKeys: new Map(), youtubeKeys: new Map() };
    const loadedTidal = {
        ...none,
        tidalKeys: new Map([["tidal-row", "tidal:42"]]),
    };
    it.each([
        ["both services", { tidal: true, youtube: true }, none, 1, 1],
        ["TIDAL only", { tidal: true }, none, 1, 0],
        ["YouTube Music only", { youtube: true }, none, 0, 1],
        ["no service", {}, none, 0, 0],
        ["a loaded TIDAL row", { tidal: true }, loadedTidal, 0, 0],
    ])(
        "asks for mapped rows with %s",
        (_name, providers, loaded, tidal, youtube) => {
            const wanted = mappedProviderRowIds(
                [full, full, mapping({ trackId: "b" })],
                loaded,
                access(providers),
            );
            expect(wanted.tidalRowIds.size).toBe(tidal);
            expect(wanted.youtubeRowIds.size).toBe(youtube);
        },
    );
});

describe("library links", () => {
    it("finds unplayed tracks behind mappings and federation links", () => {
        const copies = byKey(
            copy("library:a"),
            copy("library:peer", { dedupOfKey: "library:original" }),
            copy("library:other-peer", { dedupOfKey: "library:a" }),
            copy("tidal:42", { library: null }),
        );
        const mappings = [full, mapping({ trackId: "mapped" }), mapping()];
        expect(linkedTrackIds(copies, mappings)).toEqual(
            new Set(["mapped", "original"]),
        );
    });

    it("keeps only tracks without a copy, once each", () => {
        const copies = byKey(copy("library:a"));
        expect(missingTrackIds(copies, ["a", "b", "b"])).toEqual(
            new Set(["b"]),
        );
    });

    it("lists library tracks and leaves provider copies out", () => {
        const copies = byKey(copy("library:a"), copy("tidal:42"), copy("odd"));
        expect(libraryTrackIds(copies)).toEqual(new Set(["a"]));
    });

    it("collects each known identity once", () => {
        const copies = byKey(
            copy("library:a", { recordingMbid: "m", audioHash: "h" }),
            copy("library:b", { recordingMbid: "m" }),
            copy("library:c"),
        );
        expect(recordingIdentities(copies)).toEqual({
            mbids: new Set(["m"]),
            hashes: new Set(["h"]),
        });
    });
});

describe("toGoneCopies", () => {
    const older = goneTally("library:x", { title: "Old" }, 1, 1);
    const newer = goneTally("library:x", { title: "New" }, 1, 5);
    it.each([
        ["in order", [older, newer]],
        ["in reverse order", [newer, older]],
    ])("uses the latest names when tallies come %s", (_name, gone) => {
        const copies = toGoneCopies(new Map(), gone);
        expect(copies.map(({ key, title }) => [key, title])).toEqual([
            ["library:x", "New"],
        ]);
    });

    it("skips tracks that have a stored copy and plays without a key", () => {
        const copies = byKey(copy("tidal:42"));
        const gone = [goneTally("tidal:42"), goneTally(null)];
        expect(toGoneCopies(copies, gone)).toEqual([]);
    });
});
