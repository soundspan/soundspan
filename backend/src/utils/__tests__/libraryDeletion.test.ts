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

    /** A track as the scanner recorded it when its file had this content. */
    function track(filePath: string | null, fields = {}) {
        const file = path.join(mockConfig.music.musicPath, filePath ?? "");
        const stats = fs.statSync(file, { throwIfNoEntry: false });
        return {
            filePath,
            fileSize: BigInt(stats?.size ?? 0),
            fileModified: stats?.mtime ?? new Date(0),
            removedAt: null,
            ...fields,
        };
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
                deleteTrackFiles([track(`${shared}/Artist/Album/one.flac`)]),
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
                track("Artist/Album/one.flac"),
                track("Artist/Album/two.flac"),
                track("Artist/Album/gone.flac"),
                track(null),
            ]),
        ).toBe(2);

        expect(tree()).toEqual(["music", "music/keep.flac"]);
    });

    it("keeps artwork and playlists with their folder", () => {
        add("music/Artist/Album/one.flac");
        add("music/Artist/Album/cover.jpg");

        deleteTrackFiles([track("Artist/Album/one.flac")]);

        expect(tree()).toContain("music/Artist/Album/cover.jpg");
    });

    it("keeps a file that reused the path of a removed track", () => {
        add("music/Artist/one.flac");

        expect(
            deleteTrackFiles([
                track("Artist/one.flac", { removedAt: new Date() }),
            ]),
        ).toBe(0);
        expect(tree()).toContain("music/Artist/one.flac");
    });

    it.each([
        ["another size", "a longer recording", 0],
        ["the same size", "other", 60_000],
    ])(
        "keeps a file that was replaced by one of %s",
        (_case, content, laterMs) => {
            add("music/Artist/one.flac");
            add("music/Artist/two.flac");
            const tracks = [track("Artist/one.flac"), track("Artist/two.flac")];
            const file = path.join(root, "music/Artist/one.flac");
            fs.writeFileSync(file, content);
            const changed = new Date(
                tracks[0].fileModified.getTime() + laterMs,
            );
            fs.utimesSync(file, changed, changed);

            expect(deleteTrackFiles(tracks)).toBe(1);
            expect(tree()).toContain("music/Artist/one.flac");
            expect(tree()).not.toContain("music/Artist/two.flac");
        },
    );

    it("does not take a backslash in a name for a folder", () => {
        add("music/Artist/A/B.flac");
        add("music/Artist/A\\B.flac");

        expect(deleteTrackFiles([track("Artist/A\\B.flac")])).toBe(1);
        expect(tree()).toContain("music/Artist/A/B.flac");
    });

    it("never leaves the music folder", () => {
        add("outside.flac");
        const outside = path.join(root, "outside.flac");

        expect(
            deleteTrackFiles([
                track("../outside.flac"),
                track("Artist/../../outside.flac"),
                track(outside),
            ]),
        ).toBe(0);
        expect(fs.existsSync(outside)).toBe(true);
    });
});
