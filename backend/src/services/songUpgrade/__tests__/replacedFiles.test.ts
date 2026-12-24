import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LibraryFile } from "../../libraryFile";
import {
    canKeepReplacedFile,
    moveToReplacedFiles,
    REPLACED_FILES_FOLDER,
} from "../replacedFiles";

const SONG = "Artist/Album/01. Song.mp3";
const HELD = "Artist/Album/.soundspan-held";
const ARCHIVED = `${REPLACED_FILES_FOLDER}/${SONG}`;
const refusal = (code: string) => Object.assign(new Error(code), { code });

let root: string;
const at = (relativePath: string) => path.join(root, relativePath);
const read = (relativePath: string) => fs.readFile(at(relativePath), "utf8");
async function write(relativePath: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(at(relativePath)), { recursive: true });
    await fs.writeFile(at(relativePath), content);
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), "replaced-files-"));
    await write(HELD, "held");
});
afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
});

describe("whether a replaced file can be kept", () => {
    const check = () =>
        canKeepReplacedFile(root, { absolutePath: at(SONG) } as LibraryFile);

    it("accepts a normal library and leaves no probe behind", async () => {
        await expect(check()).resolves.toBe(true);
        await expect(fs.readdir(at(REPLACED_FILES_FOLDER))).resolves.toEqual(
            [],
        );
        await expect(fs.readdir(at("Artist/Album"))).resolves.toEqual([
            path.basename(HELD),
        ]);
    });

    it("refuses a hidden folder that is a link", async () => {
        await fs.mkdir(at("elsewhere"));
        await fs.symlink(at("elsewhere"), at(REPLACED_FILES_FOLDER));
        await expect(check()).resolves.toBe(false);
    });

    it("refuses a hidden folder that is a file", async () => {
        await write(REPLACED_FILES_FOLDER, "");
        await expect(check()).resolves.toBe(false);
    });

    it("refuses a hidden folder that takes no files", async () => {
        jest.spyOn(fs, "writeFile").mockRejectedValueOnce(refusal("EROFS"));
        await expect(check()).resolves.toBe(false);
    });

    it("refuses when the old file's folder has no hard links", async () => {
        jest.spyOn(fs, "link").mockRejectedValueOnce(refusal("EPERM"));
        await expect(check()).resolves.toBe(false);
    });
});

describe("moving a file into the hidden folder", () => {
    const save = jest.fn(async (_archivePath: string) => {});
    const move = () => moveToReplacedFiles(root, HELD, SONG, save);
    beforeEach(() => save.mockReset().mockResolvedValue(undefined));

    it("keeps the file under its original path", async () => {
        await expect(move()).resolves.toBe(ARCHIVED);
        await expect(read(ARCHIVED)).resolves.toBe("held");
        await expect(read(HELD)).rejects.toThrow("ENOENT");
    });

    it("saves the reserved name before the file moves", async () => {
        save.mockImplementation(async (archivePath) => {
            await expect(read(archivePath)).resolves.toBe("");
            await expect(read(HELD)).resolves.toBe("held");
        });
        await move();
        expect(save).toHaveBeenCalledWith(ARCHIVED);
    });

    it("numbers the name and never overwrites earlier files", async () => {
        const second = ARCHIVED.replace(".mp3", " (1).mp3");
        const third = ARCHIVED.replace(".mp3", " (2).mp3");
        await write(ARCHIVED, "first");
        await write(second, "second");
        await expect(move()).resolves.toBe(third);
        await expect(read(ARCHIVED)).resolves.toBe("first");
        await expect(read(second)).resolves.toBe("second");
        await expect(read(third)).resolves.toBe("held");
    });

    it("copies the file when the mount refuses a rename", async () => {
        jest.spyOn(fs, "rename").mockRejectedValueOnce(refusal("EXDEV"));
        await expect(move()).resolves.toBe(ARCHIVED);
        await expect(read(ARCHIVED)).resolves.toBe("held");
        await expect(read(HELD)).rejects.toThrow("ENOENT");
    });

    it("keeps the held file and frees the name when the move fails", async () => {
        jest.spyOn(fs, "rename").mockRejectedValueOnce(refusal("EACCES"));
        await expect(move()).rejects.toThrow("EACCES");
        await expect(read(HELD)).resolves.toBe("held");
        await expect(read(ARCHIVED)).rejects.toThrow("ENOENT");
    });

    it("moves nothing when the reservation cannot be saved", async () => {
        save.mockRejectedValue(new Error("database gone"));
        await expect(move()).rejects.toThrow("database gone");
        await expect(read(HELD)).resolves.toBe("held");
        await expect(read(ARCHIVED)).rejects.toThrow("ENOENT");
    });

    it("keeps a file that arrived although the move reported a failure", async () => {
        const rename = fs.rename;
        jest.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
            await rename(from, to);
            throw refusal("EIO");
        });
        await expect(move()).rejects.toThrow("EIO");
        await expect(read(ARCHIVED)).resolves.toBe("held");
    });

    it("refuses an artist folder that links out of the hidden folder", async () => {
        await fs.mkdir(at("elsewhere"));
        await fs.mkdir(at(REPLACED_FILES_FOLDER));
        await fs.symlink(
            at("elsewhere"),
            at(`${REPLACED_FILES_FOLDER}/Artist`),
        );
        await expect(move()).rejects.toThrow("not inside the library");
        expect(save).not.toHaveBeenCalled();
        await expect(read(HELD)).resolves.toBe("held");
    });

    it("reports a name that the folder cannot take", async () => {
        jest.spyOn(fs, "writeFile").mockRejectedValueOnce(refusal("ENOSPC"));
        await expect(move()).rejects.toThrow("ENOSPC");
        await expect(read(HELD)).resolves.toBe("held");
    });
});
