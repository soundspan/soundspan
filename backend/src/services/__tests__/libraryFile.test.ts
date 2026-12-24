import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookUpLibraryFile } from "../libraryFile";

describe("lookUpLibraryFile", () => {
    let root: string;
    let music: string;

    beforeAll(async () => {
        root = await mkdtemp(join(tmpdir(), "library-file-"));
        music = join(root, "music");
        await mkdir(join(music, "Artist/Album"), { recursive: true });
        await mkdir(join(music, ".soundspan-replaced"));
        await mkdir(join(root, "outside"));
        await writeFile(join(music, "Artist/Album/song.flac"), "song");
        await writeFile(join(music, ".soundspan-replaced/song.mp3"), "old");
        await writeFile(join(root, "outside/song.flac"), "other");
        await symlink(join(root, "outside"), join(music, "Linked"));
        await symlink(join(music, "Artist"), join(music, "Alias"));
        await symlink(
            join(music, "Artist/Album/song.flac"),
            join(music, "Artist/Album/link.flac"),
        );
        await symlink(music, join(root, "music-link"));
    });
    afterAll(() => rm(root, { recursive: true, force: true }));

    it("finds a regular file, also when the music folder is a link", async () => {
        const relativePath = "Artist/Album/song.flac";
        for (const base of [music, join(root, "music-link")])
            await expect(
                lookUpLibraryFile(base, relativePath),
            ).resolves.toMatchObject({
                kind: "file",
                file: { relativePath, absolutePath: join(base, relativePath) },
            });
    });

    it.each([
        ["a linked file", "Artist/Album/link.flac"],
        ["a linked folder that leads outside", "Linked/song.flac"],
        ["a linked folder inside the library", "Alias/Album/song.flac"],
        ["a folder", "Artist/Album"],
        ["a hidden folder", ".soundspan-replaced/song.mp3"],
        ["a path outside the library", "../outside/song.flac"],
        ["the music folder itself", "."],
    ])("refuses %s", async (_case, path) => {
        await expect(lookUpLibraryFile(music, path)).resolves.toEqual({
            kind: "refused",
        });
    });

    it.each(["Artist/Album/gone.flac", "Artist/Album/song.flac/inside.flac"])(
        "reports the missing path %s",
        async (path) => {
            await expect(lookUpLibraryFile(music, path)).resolves.toEqual({
                kind: "missing",
            });
        },
    );
});
