import { toTidalSong, toYoutubeSong } from "../providerSong";

const row = {
    id: "row-1",
    title: " Fake Empire ",
    artist: "The National",
    album: "Boxer",
    duration: 205,
    isrc: "GBAAA0000001",
};
const names = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    duration: 205,
};

describe("songs of provider tracks", () => {
    it("links a TIDAL song to its row and ISRC", () => {
        expect(toTidalSong(row)).toEqual({
            ...names,
            isrc: "GBAAA0000001",
            row: { trackTidalId: "row-1" },
        });
    });

    it("links a YouTube Music song to its row", () => {
        expect(toYoutubeSong(row)).toEqual({
            ...names,
            isrc: null,
            row: { trackYtMusicId: "row-1" },
        });
    });

    it.each([
        { title: "Unknown" },
        { title: "  " },
        { artist: "Unknown Artist" },
        { artist: "" },
    ])("does not describe a track with %j", (placeholder) => {
        expect(toTidalSong({ ...row, ...placeholder })).toBeNull();
        expect(toYoutubeSong({ ...row, ...placeholder })).toBeNull();
    });

    it("admits that it does not know the album and the length", () => {
        expect(
            toTidalSong({ ...row, album: "Unknown Album", duration: 0 }),
        ).toMatchObject({ album: null, duration: null });
    });
});
