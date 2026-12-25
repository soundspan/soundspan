jest.mock("../../../utils/db", () => ({ prisma: {} }));
jest.mock("../../listenerTaste/tasteHints", () => ({}));
jest.mock("../../listenerTaste/tastePreview", () => ({}));

import { plainStart, rankCopies, type WantedSong } from "../libraryCopies";

const SONG: WantedSong = {
    songKey: "air|sexyboy",
    title: "Sexy Boy",
    artistName: "Air",
    artistMbid: "mbid-air",
    durationSec: 298,
    isrc: "FRZ119800010",
};
type Candidate = Parameters<typeof rankCopies>[1][number];
const track = (
    id: string,
    {
        artist = "air",
        ...overrides
    }: Partial<Candidate> & { artist?: string } = {},
): Candidate => ({
    id,
    title: "Sexy Boy",
    duration: 298,
    isrc: null,
    origin: "LOCAL",
    album: { artist: { name: artist, normalizedName: artist, mbid: artist } },
    ...overrides,
});

describe("rankCopies", () => {
    it("prefers local files, then the closest length", () => {
        const copies = rankCopies(SONG, [
            track("peer", { origin: "FEDERATED" }),
            track("longer", { duration: 310 }),
            track("exact"),
            track("exact"),
        ]);
        expect(copies).toEqual(["exact", "longer", "peer"]);
    });

    it("accepts editions and refuses other versions, artists and cuts", () => {
        const copies = rankCopies(SONG, [
            track("remaster", { title: "Sexy Boy (Remastered 2008)" }),
            track("guest", { title: "Sexy Boy (with Beck)" }),
            track("live", { title: "Sexy Boy (Live)" }),
            track("cover", { artist: "moby" }),
            track("extended", { duration: 420 }),
        ]);
        expect(copies).toEqual(["guest", "remaster"]);
    });

    it("finds an artist by MusicBrainz id and a recording by ISRC", () => {
        const copies = rankCopies(SONG, [
            track("other-spelling", { artist: "mbid-air" }),
            track("soundtrack", {
                artist: "various artists",
                title: "Theme",
                isrc: SONG.isrc,
            }),
        ]);
        expect(copies).toEqual(["other-spelling", "soundtrack"]);
    });

    it("accepts any length while the length of the song is unknown", () => {
        const copies = rankCopies({ ...SONG, durationSec: null }, [
            track("any", { duration: 420 }),
        ]);
        expect(copies).toEqual(["any"]);
    });
});

describe("plainStart", () => {
    it.each([
        ["Don’t Stop", "Don"],
        ["Good Luck, Babe!", "Good Luck"],
        ["(I Can't Get No) Satisfaction", ""],
        ["夜に駆ける", ""],
    ])("reads %s as %s", (title, start) => {
        expect(plainStart(title)).toBe(start);
    });
});
