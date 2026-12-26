import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { publishDownload } from "../publishDownload";

describe("publishDownload", () => {
    let folder: string;
    let staged: string;
    let target: string;

    beforeEach(async () => {
        folder = await fs.mkdtemp(path.join(os.tmpdir(), "soundspan-publish-"));
        staged = path.join(folder, "Song.flac.part");
        target = path.join(folder, "Song.flac");
        await fs.writeFile(staged, "download");
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        await fs.rm(folder, { recursive: true, force: true });
    });

    async function contents(): Promise<Record<string, string>> {
        const names = await fs.readdir(folder);
        const entries = names.map(async (name) => [
            name,
            await fs.readFile(path.join(folder, name), "utf8"),
        ]);
        return Object.fromEntries(await Promise.all(entries));
    }

    function refuseLinks(code: string): void {
        jest.spyOn(fs, "link").mockRejectedValue(
            Object.assign(new Error(code), { code }),
        );
    }

    describe.each([
        ["with hard links", undefined],
        ["without hard links", "EPERM"],
    ])("%s", (_name, code) => {
        beforeEach(() => {
            if (code) refuseLinks(code);
        });

        it("files a download under a free name", async () => {
            await expect(publishDownload(staged, target)).resolves.toBe(target);
            await expect(contents()).resolves.toEqual({
                "Song.flac": "download",
            });
        });

        it("keeps a different file and numbers the download", async () => {
            await fs.writeFile(target, "my own recording");
            await fs.writeFile(
                path.join(folder, "Song (2).flac"),
                "another recording",
            );

            await expect(publishDownload(staged, target)).resolves.toBe(
                path.join(folder, "Song (3).flac"),
            );
            await expect(contents()).resolves.toEqual({
                "Song.flac": "my own recording",
                "Song (2).flac": "another recording",
                "Song (3).flac": "download",
            });
        });

        it("keeps the file of the same size and drops the download", async () => {
            await fs.writeFile(target, "original");

            await expect(publishDownload(staged, target)).resolves.toBe(target);
            await expect(contents()).resolves.toEqual({
                "Song.flac": "original",
            });
        });
    });

    it("publishes nothing once the batch stopped", async () => {
        await expect(
            publishDownload(
                staged,
                target,
                AbortSignal.abort(new Error("stop")),
            ),
        ).rejects.toThrow("stop");
        await expect(contents()).resolves.toEqual({
            "Song.flac.part": "download",
        });
    });

    it("reports a full disk and leaves no library file", async () => {
        refuseLinks("EPERM");
        jest.spyOn(fs, "copyFile").mockRejectedValue(
            Object.assign(new Error("disk full"), { code: "ENOSPC" }),
        );

        await expect(publishDownload(staged, target)).rejects.toThrow(
            "disk full",
        );
        await expect(contents()).resolves.toEqual({
            "Song.flac.part": "download",
        });
    });
});
