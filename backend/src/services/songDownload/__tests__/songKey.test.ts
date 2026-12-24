import { parseSongKey, songKey } from "../songKey";

describe("song target keys", () => {
    it.each([
        ["tidal:12345", { provider: "tidal", trackId: 12345 }],
        [
            "ytmusic:dQw4w9WgXcQ",
            { provider: "youtube", videoId: "dQw4w9WgXcQ" },
        ],
        [
            "ytmusic:-_abcDEF012",
            { provider: "youtube", videoId: "-_abcDEF012" },
        ],
    ] as const)("reads and writes %s", (key, target) => {
        expect(parseSongKey(key)).toEqual(target);
        expect(songKey(target)).toBe(key);
    });

    it.each([
        "",
        "12345",
        "tidal:",
        "tidal:0",
        "tidal:-1",
        "tidal:1.5",
        "tidal:0012",
        "tidal:1e3",
        "tidal: 12",
        "tidal:2147483648",
        "ytmusic:short",
        "ytmusic:dQw4w9WgXcQ2",
        "ytmusic:dQw4w9/gXcQ",
        "library:clx1",
        "pendingTrack:clx1",
        "0b3f7a36-3f0f-4a53-9a36-0f5c1f0f9b11",
    ])("rejects %p", (key) => {
        expect(parseSongKey(key)).toBeNull();
    });
});
