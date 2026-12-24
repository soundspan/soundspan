import { readHeldFiles, readUpgradeTarget } from "../songUpgradeTarget";

const target = {
    replacesTrackId: "track-1",
    replacesPath: "Artist/Album/01. Song.mp3",
    replacesIdentity: "ytmusic:dQw4w9WgXcQ",
    recordingTitle: "Song",
    recordingArtist: "Artist",
    recordingAlbum: "Album",
    recordingDuration: 205,
};
const claim = { path: "Artist/Album/.soundspan-a", size: 5, modifiedMs: 1.5 };

describe("the upgrade that a song job carries", () => {
    it("is read next to unrelated progress", () => {
        expect(readUpgradeTarget({ ...target, statusText: "Queued" })).toEqual(
            target,
        );
        const moved = { ...target, replacementPath: "Artist/Album/Song.flac" };
        expect(readUpgradeTarget(moved)).toEqual(moved);
    });

    it.each([
        ["no metadata", null],
        ["an ordinary download", { automatic: true }],
        ["a TIDAL identity", { ...target, replacesIdentity: "tidal:42" }],
        ["a cut identity", { ...target, replacesIdentity: "ytmusic:short" }],
        ["no recording length", { ...target, recordingDuration: 0 }],
        ["an empty path", { ...target, replacesPath: "" }],
    ])("is nothing for %s", (_case, metadata) => {
        expect(readUpgradeTarget(metadata)).toBeNull();
    });
});

describe("names that attempts have saved", () => {
    it("are empty for a job that has claimed nothing", () => {
        const none = { claims: [], archivePaths: [] };
        expect(readHeldFiles(target)).toEqual(none);
        expect(readHeldFiles(null)).toEqual(none);
    });

    it("keep their order", () => {
        const held = {
            claims: [claim, { ...claim, path: "Artist/Album/.soundspan-b" }],
            archivePaths: [".soundspan-replaced/a", ".soundspan-replaced/b"],
        };
        expect(readHeldFiles({ ...target, ...held })).toEqual(held);
    });
});
