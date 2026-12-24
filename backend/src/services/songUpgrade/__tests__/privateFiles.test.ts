import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    claimFile,
    copyVerified,
    fileErrorCode,
    privateNameFor,
    putFileBack,
    supportsSafeLinks,
    takeFromArchive,
} from "../privateFiles";

const SONG = "Artist/Album/01. Song.mp3";
const HELD = "Artist/Album/.soundspan-held";
const ARCHIVED = ".soundspan-replaced/Artist/Album/01. Song.mp3";
const refusal = (code: string) => Object.assign(new Error(code), { code });

let root: string;
const at = (relativePath: string) => path.join(root, relativePath);
const read = (relativePath: string) => fs.readFile(at(relativePath), "utf8");
const list = async (folder = "Artist/Album") =>
    (await fs.readdir(at(folder))).sort();
async function write(relativePath: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(at(relativePath)), { recursive: true });
    await fs.writeFile(at(relativePath), content);
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), "private-files-"));
    await fs.mkdir(at("Artist/Album"), { recursive: true });
});
afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
});

describe("names of held files", () => {
    it("hides the file from the scanner in its own folder", () => {
        const first = privateNameFor(SONG);
        expect(path.dirname(first)).toBe("Artist/Album");
        expect(path.basename(first)).toMatch(/^\.soundspan-[0-9a-f-]{36}$/);
        expect(privateNameFor(SONG)).not.toBe(first);
    });

    it.each([
        [refusal("EIO"), "EIO"],
        [new Error("plain"), "unknown"],
        [{ code: 5 }, "unknown"],
        [null, "unknown"],
        ["EIO", "unknown"],
    ])("reads the code of %p as %s", (error, code) => {
        expect(fileErrorCode(error)).toBe(code);
    });
});

describe("claiming a file", () => {
    it("gives the file its private name", async () => {
        await write(SONG, "song");
        await expect(claimFile(root, SONG, HELD)).resolves.toBe(true);
        await expect(list()).resolves.toEqual([path.basename(HELD)]);
        await expect(read(HELD)).resolves.toBe("song");
    });

    it("says when nothing is there any more", async () => {
        await expect(claimFile(root, SONG, HELD)).resolves.toBe(false);
    });

    it("reports every other failure", async () => {
        await write(SONG, "song");
        jest.spyOn(fs, "rename").mockRejectedValueOnce(refusal("EACCES"));
        await expect(claimFile(root, SONG, HELD)).rejects.toThrow("EACCES");
        await expect(read(SONG)).resolves.toBe("song");
    });
});

describe("putting a file back", () => {
    beforeEach(() => write(HELD, "held"));

    it("returns the wanted name when it is free", async () => {
        await expect(putFileBack(root, HELD, SONG)).resolves.toBe(SONG);
        await expect(list()).resolves.toEqual(["01. Song.mp3"]);
        await expect(read(SONG)).resolves.toBe("held");
    });

    it("never overwrites a file that took the name", async () => {
        await write(SONG, "newcomer");
        const visible = await putFileBack(root, HELD, SONG);
        expect(visible).toMatch(
            /^Artist\/Album\/01\. Song \(soundspan [0-9a-f]{8}\)\.mp3$/,
        );
        await expect(read(SONG)).resolves.toBe("newcomer");
        await expect(read(visible!)).resolves.toBe("held");
        await expect(list()).resolves.toHaveLength(2);
    });

    it("shows the file under another name when links are refused", async () => {
        jest.spyOn(fs, "link").mockRejectedValueOnce(refusal("EPERM"));
        const visible = await putFileBack(root, HELD, SONG);
        expect(visible).toContain("(soundspan ");
        await expect(read(visible!)).resolves.toBe("held");
    });

    it("says when another attempt has moved the file", async () => {
        await fs.unlink(at(HELD));
        await expect(putFileBack(root, HELD, SONG)).resolves.toBeNull();
    });

    it("says when the file goes away while its name is taken", async () => {
        await write(SONG, "newcomer");
        const link = fs.link;
        jest.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
            await fs.unlink(at(HELD));
            await fs.writeFile(from, "");
            await link(from, to).finally(() => fs.unlink(from));
        });
        await expect(putFileBack(root, HELD, SONG)).resolves.toBeNull();
        await expect(read(SONG)).resolves.toBe("newcomer");
    });
});

describe("the proof that a folder has safe links", () => {
    const probe = () => supportsSafeLinks(at("Artist/Album"));

    it("accepts a normal folder and leaves nothing behind", async () => {
        await expect(probe()).resolves.toBe(true);
        await expect(list()).resolves.toEqual([]);
    });

    it.each(["EPERM", "ENOTSUP"])(
        "refuses a folder where links fail with %s",
        async (code) => {
            jest.spyOn(fs, "link").mockRejectedValueOnce(refusal(code));
            await expect(probe()).resolves.toBe(false);
            await expect(list()).resolves.toEqual([]);
        },
    );

    it("refuses links that replace a taken name", async () => {
        jest.spyOn(fs, "link").mockResolvedValue(undefined);
        await expect(probe()).resolves.toBe(false);
    });

    it("refuses a folder that is missing", async () => {
        await expect(supportsSafeLinks(at("Nowhere"))).resolves.toBe(false);
    });
});

describe("a verified copy", () => {
    it("fills the caller's name and keeps the source", async () => {
        await write(HELD, "held");
        await write(SONG, "");
        await copyVerified(at(HELD), at(SONG));
        await expect(read(SONG)).resolves.toBe("held");
        await expect(read(HELD)).resolves.toBe("held");
        await expect(list()).resolves.toHaveLength(2);
    });

    it("never shows a copy that differs from its source", async () => {
        await write(HELD, "held");
        await write(SONG, "");
        jest.spyOn(fs, "copyFile").mockImplementationOnce((_from, to) =>
            fs.writeFile(to, "he"),
        );
        await expect(copyVerified(at(HELD), at(SONG))).rejects.toThrow(
            "incomplete",
        );
        await expect(read(SONG)).resolves.toBe("");
        await expect(list()).resolves.toHaveLength(2);
    });
});

describe("taking a file from the hidden folder", () => {
    beforeEach(() => write(ARCHIVED, "archived"));

    it("moves the file", async () => {
        await takeFromArchive(root, ARCHIVED, HELD);
        await expect(read(HELD)).resolves.toBe("archived");
        await expect(read(ARCHIVED)).rejects.toThrow("ENOENT");
    });

    it("copies the file on a union mount and keeps the archive", async () => {
        jest.spyOn(fs, "rename").mockRejectedValueOnce(refusal("EXDEV"));
        await takeFromArchive(root, ARCHIVED, HELD);
        await expect(read(HELD)).resolves.toBe("archived");
        await expect(read(ARCHIVED)).resolves.toBe("archived");
    });

    it("reports every other failure", async () => {
        jest.spyOn(fs, "rename").mockRejectedValueOnce(refusal("EACCES"));
        await expect(takeFromArchive(root, ARCHIVED, HELD)).rejects.toThrow(
            "EACCES",
        );
        await expect(list()).resolves.toEqual([]);
    });
});
