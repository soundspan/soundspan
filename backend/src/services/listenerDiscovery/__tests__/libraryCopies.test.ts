jest.mock("../../../utils/db", () => ({ prisma: {} }));
jest.mock("../../listenerTaste/tasteHints", () => ({}));
jest.mock("../../listenerTaste/tastePreview", () => ({}));

import { rankCopies, toComparable, type WantedSong } from "../libraryCopies";

const AIR = "f59c5520-5f46-4d2c-b2c4-822eabf53419";
const OTHER = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
const SONG: WantedSong = {
    songKey: "air|sexyboy",
    title: "Sexy Boy",
    artistName: "Air",
    artistMbid: AIR,
    durationSec: 298,
    isrc: "FRZ119800010",
};
type Candidate = Parameters<typeof toComparable>[0];
type TrackSeed = Partial<Candidate> & { artist?: string; mbid?: string };
const track = (
    id: string,
    { artist = "Air", mbid = "temp-1", ...overrides }: TrackSeed = {},
) =>
    toComparable({
        id,
        title: "Sexy Boy",
        duration: 298,
        isrc: null,
        origin: "LOCAL",
        album: { artist: { name: artist, mbid } },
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

    it("finds an artist by any form of its MusicBrainz id", () => {
        const encoded = Buffer.from(AIR).toString("base64url");
        const copies = rankCopies(SONG, [
            track("tagged", { artist: "AIR [FR]", mbid: AIR.toUpperCase() }),
            track("peer", {
                artist: "Air (band)",
                mbid: `federation:peer:${encoded}`,
                origin: "FEDERATED",
            }),
        ]);
        expect(copies).toEqual(["tagged", "peer"]);
    });

    it("accepts a namesake with another id only when the lengths agree", () => {
        const copies = rankCopies(SONG, [
            track("old-id", { mbid: OTHER, duration: 299 }),
            track("namesake", { mbid: OTHER, duration: 310 }),
            track("unknown-length", { mbid: OTHER, duration: 0 }),
        ]);
        expect(copies).toEqual(["old-id"]);
    });

    it("prefers the exact recording over one with the same length", () => {
        const copies = rankCopies(SONG, [
            track("a-other", { isrc: "GBAYE9700105" }),
            track("b-exact", { isrc: SONG.isrc, duration: 301 }),
        ]);
        expect(copies).toEqual(["b-exact", "a-other"]);
    });

    it("refuses the right ISRC on another cut", () => {
        const wrongTag = track("mix", { isrc: SONG.isrc, duration: 420 });
        expect(rankCopies(SONG, [wrongTag])).toEqual([]);
    });

    it("prefers a known length over an unknown one", () => {
        const copies = rankCopies(SONG, [
            track("a-unknown", { duration: 0 }),
            track("b-known", { duration: 299 }),
        ]);
        expect(copies).toEqual(["b-known", "a-unknown"]);
    });

    it("finds a recording under another artist by ISRC", () => {
        const copies = rankCopies(SONG, [
            track("soundtrack", {
                artist: "Various Artists",
                title: "Theme",
                isrc: "fr-z11-98-00010",
            }),
        ]);
        expect(copies).toEqual(["soundtrack"]);
    });

    it.each([
        ["Dont Stop", "Don’t Stop"],
        ["Heroes", "“Heroes”"],
        ["You (Drive Me) Crazy", "You [Drive Me] Crazy"],
        ["luther (with SZA)", "luther"],
        ["... Ready For It?", "...Ready for It?"],
        ["Für Elise", "Fur Elise"],
        ["夜に駆ける", "夜に駆ける"],
    ])("reads %s and %s as one title", (title, stored) => {
        const song = { ...SONG, title, isrc: null };
        expect(rankCopies(song, [track("copy", { title: stored })])).toEqual([
            "copy",
        ]);
    });

    it("accepts any length while the length of the song is unknown", () => {
        const copies = rankCopies({ ...SONG, durationSec: null }, [
            track("any", { duration: 420 }),
        ]);
        expect(copies).toEqual(["any"]);
    });
});
