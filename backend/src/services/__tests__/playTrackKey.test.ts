import { parsePlayTrackKey, playTrackKey } from "../playTrackKey";

describe("parsePlayTrackKey", () => {
    it.each([
        { source: "local", trackId: "cm1" },
        { source: "tidal", tidalTrackId: 42 },
        { source: "youtube", youtubeVideoId: "a:b-_c" },
    ] as const)("reads back the key of %j", (track) => {
        expect(parsePlayTrackKey(playTrackKey(track))).toEqual(track);
    });

    it.each([
        "",
        "library",
        "library:",
        "tidal:",
        "tidal:x",
        "tidal:0",
        "tidal:1.5",
        "tidal:9999999999",
        "spotify:1",
    ])("rejects %j", (key) => expect(parsePlayTrackKey(key)).toBeNull());
});
