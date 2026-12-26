import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mockConfig = { music: { musicPath: "" } };
jest.mock("../../config", () => ({ config: mockConfig }));

import { deleteTrackFiles } from "../libraryDeletion";

describe("deleteTrackFiles", () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "soundspan-delete-"));
        mockConfig.music.musicPath = path.join(root, "music");
        add("music/keep.flac");
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    function add(relativePath: string): void {
        const file = path.join(root, relativePath);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "audio");
    }

    function tree(): string[] {
        return fs
            .readdirSync(root, { recursive: true, encoding: "utf8" })
            .sort();
    }

    it.each(["Singles", "Various Artists", "Soulseek", "discovery"])(
        "keeps other music in the shared folder %s",
        (shared) => {
            add(`music/${shared}/Artist/Album/one.flac`);
            add(`music/${shared}/Artist/not scanned yet.flac`);
            add(`music/${shared}/Other/Album/two.flac`);

            expect(
                deleteTrackFiles([
                    { filePath: `${shared}/Artist/Album/one.flac` },
                ]),
            ).toBe(1);

            expect(tree()).toEqual([
                "music",
                `music/${shared}`,
                `music/${shared}/Artist`,
                `music/${shared}/Artist/not scanned yet.flac`,
                `music/${shared}/Other`,
                `music/${shared}/Other/Album`,
                `music/${shared}/Other/Album/two.flac`,
                "music/keep.flac",
            ]);
        },
    );

    it("removes the folders that it empties, up to the music folder", () => {
        add("music/Artist/Album/one.flac");
        add("music/Artist/Album/two.flac");

        expect(
            deleteTrackFiles([
                { filePath: "Artist/Album/one.flac" },
                { filePath: "Artist/Album/two.flac" },
                { filePath: "Artist/Album/gone.flac" },
                { filePath: null },
            ]),
        ).toBe(2);

        expect(tree()).toEqual(["music", "music/keep.flac"]);
    });

    it("keeps artwork and playlists with their folder", () => {
        add("music/Artist/Album/one.flac");
        add("music/Artist/Album/cover.jpg");

        deleteTrackFiles([{ filePath: "Artist/Album/one.flac" }]);

        expect(tree()).toContain("music/Artist/Album/cover.jpg");
    });

    it("keeps a file that reused the path of a removed track", () => {
        add("music/Artist/one.flac");

        expect(
            deleteTrackFiles([
                { filePath: "Artist/one.flac", removedAt: new Date() },
            ]),
        ).toBe(0);
        expect(tree()).toContain("music/Artist/one.flac");
    });

    it("keeps a file that changed after the last scan", () => {
        add("music/Artist/one.flac");
        add("music/Artist/two.flac");

        expect(
            deleteTrackFiles([
                { filePath: "Artist/one.flac", fileSize: 999n },
                { filePath: "Artist/two.flac", fileSize: 5n },
            ]),
        ).toBe(1);
        expect(tree()).toContain("music/Artist/one.flac");
        expect(tree()).not.toContain("music/Artist/two.flac");
    });

    it("does not take a backslash in a name for a folder", () => {
        add("music/Artist/A/B.flac");
        add("music/Artist/A\\B.flac");

        expect(deleteTrackFiles([{ filePath: "Artist/A\\B.flac" }])).toBe(1);
        expect(tree()).toContain("music/Artist/A/B.flac");
    });

    it("never leaves the music folder", () => {
        add("outside.flac");
        const outside = path.join(root, "outside.flac");

        expect(
            deleteTrackFiles([
                { filePath: "../outside.flac" },
                { filePath: "Artist/../../outside.flac" },
                { filePath: outside },
            ]),
        ).toBe(0);
        expect(fs.existsSync(outside)).toBe(true);
    });
});
