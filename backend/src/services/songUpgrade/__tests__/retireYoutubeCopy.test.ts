/** Names that attempts of the job have saved, as the job row keeps them. */
const mockHeld: HeldYoutubeFiles = { claims: [], archivePaths: [] };
const mockJob = { active: true };
const mockSaveSongProgress = jest.fn();
const mockDelay = jest.fn();
jest.mock("node:timers/promises", () => ({ setTimeout: mockDelay }));
jest.mock("../../songDownload/songJobProgress", () => ({
    saveSongProgress: mockSaveSongProgress,
}));
jest.mock("../heldFiles", () => ({
    loadHeldFiles: async () => structuredClone(mockHeld),
    saveClaim: async (_job: unknown, claim: FileClaim) => {
        if (mockJob.active) mockHeld.claims.push(claim);
        return mockJob.active;
    },
    saveArchivePath: async (_job: unknown, archivePath: string) => {
        mockHeld.archivePaths.push(archivePath);
    },
}));

import type { DownloadJob } from "@prisma/client";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    type AudioFixture,
    digestOf,
    mp3File,
} from "../../__tests__/support/audioFixtures";
import type {
    FileClaim,
    HeldYoutubeFiles,
} from "../../songDownload/songUpgradeTarget";
import {
    type OldFile,
    releaseClaims,
    restoreYoutubeCopy,
    retireYoutubeCopy,
} from "../retireYoutubeCopy";

const SONG = "The National/Boxer/01. Fake Empire.mp3";
const ARCHIVED = `.soundspan-replaced/${SONG}`;
const tags: AudioFixture = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    comment: "ytmusic:dQw4w9WgXcQ",
    seconds: 205,
};
const youtubeBytes = mp3File(tags);
const curated = mp3File({ ...tags, comment: "", seed: 5 });
const { rename } = fs;
const refusal = (code: string) => Object.assign(new Error(code), { code });

let old: OldFile;
const at = (relativePath: string) => path.join(old.musicPath, relativePath);
const read = async (relativePath: string) =>
    digestOf(await fs.readFile(at(relativePath)));
async function write(relativePath: string, bytes: Buffer): Promise<void> {
    await fs.mkdir(path.dirname(at(relativePath)), { recursive: true });
    await fs.writeFile(at(relativePath), bytes);
}
async function listFiles(): Promise<string[]> {
    const entries = await fs.readdir(old.musicPath, {
        recursive: true,
        withFileTypes: true,
    });
    return entries
        .filter((entry) => entry.isFile())
        .map((entry) =>
            path.relative(
                old.musicPath,
                path.join(entry.parentPath, entry.name),
            ),
        )
        .sort();
}

/** Run something just before the old file gets its private name. */
function beforeClaim(act: () => Promise<void>): void {
    jest.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (from === at(SONG)) await act();
        return rename(from, to);
    });
}

/** Refuse to move files between folders, as some mounts do. */
function refuseBetweenFolders(code: string): void {
    jest.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (path.dirname(String(from)) !== path.dirname(String(to)))
            throw refusal(code);
        return rename(from, to);
    });
}

beforeEach(async () => {
    mockHeld.claims = [];
    mockHeld.archivePaths = [];
    mockJob.active = true;
    mockSaveSongProgress.mockReset().mockResolvedValue({});
    mockDelay.mockReset().mockResolvedValue(undefined);
    old = {
        job: { id: "job-1" } as DownloadJob,
        musicPath: await fs.mkdtemp(path.join(tmpdir(), "retire-copy-")),
        target: {
            replacesTrackId: "track-1",
            replacesPath: SONG,
            replacesIdentity: "ytmusic:dQw4w9WgXcQ",
            recordingTitle: tags.title,
            recordingArtist: tags.artist,
            recordingAlbum: tags.album,
            recordingDuration: tags.seconds,
        },
    };
    await write(SONG, youtubeBytes);
});
afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(old.musicPath, { recursive: true, force: true });
});

describe("hiding a replaced YouTube file", () => {
    it("keeps the file in the hidden folder and records where", async () => {
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        await expect(listFiles()).resolves.toEqual([ARCHIVED]);
        await expect(read(ARCHIVED)).resolves.toBe(digestOf(youtubeBytes));
        expect(mockSaveSongProgress).toHaveBeenCalledWith(old.job, {
            replacedFilePath: ARCHIVED,
        });
    });

    it("has nothing to do when the file is gone", async () => {
        await fs.unlink(at(SONG));
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        expect(mockHeld.claims).toEqual([]);
    });

    it("does not touch the file once the job has ended", async () => {
        mockJob.active = false;
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        await expect(listFiles()).resolves.toEqual([SONG]);
    });

    it.each<[string, Buffer]>([
        ["a file of unknown origin", curated],
        [
            "another YouTube recording",
            mp3File({ ...tags, comment: "ytmusic:otherVideo1" }),
        ],
        ["a copy on another album", mp3File({ ...tags, album: "Best Of" })],
        ["a copy by another artist", mp3File({ ...tags, artist: "Guest" })],
    ])("leaves %s at the old path", async (_case, bytes) => {
        await write(SONG, bytes);
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        expect(mockHeld.claims).toEqual([]);
        await expect(read(SONG)).resolves.toBe(digestOf(bytes));
    });

    it("gives a curated file its name back when it arrives at the last moment", async () => {
        beforeClaim(() => write(SONG, curated));
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        await expect(listFiles()).resolves.toEqual([SONG]);
        await expect(read(SONG)).resolves.toBe(digestOf(curated));
    });

    it("returns a curated file on a union mount too", async () => {
        jest.spyOn(fs, "rename").mockImplementation(async (from, to) => {
            if (from === at(SONG)) await write(SONG, curated);
            if (path.dirname(String(from)) !== path.dirname(String(to)))
                throw refusal("EXDEV");
            return rename(from, to);
        });
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        await expect(listFiles()).resolves.toEqual([SONG]);
        await expect(read(SONG)).resolves.toBe(digestOf(curated));
    });

    it("does not trust a file with the same tags that nobody inspected", async () => {
        const twin = mp3File({ ...tags, seconds: 206 });
        beforeClaim(() => write(SONG, twin));
        await retireYoutubeCopy(old);
        await expect(read(SONG)).resolves.toBe(digestOf(twin));
    });

    it("keeps two curated files when the name is taken again", async () => {
        const second = mp3File({ ...tags, comment: "", seed: 6 });
        jest.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
            await write(SONG, curated);
            await rename(from, to);
            await write(SONG, second);
        });
        await retireYoutubeCopy(old);
        const renamed = (await listFiles()).filter((file) => file !== SONG);
        expect(renamed).toEqual([expect.stringContaining("(soundspan ")]);
        await expect(read(SONG)).resolves.toBe(digestOf(second));
        await expect(read(renamed[0])).resolves.toBe(digestOf(curated));
    });

    it("tries again after a temporary failure", async () => {
        jest.spyOn(fs, "rename").mockRejectedValueOnce(refusal("EBUSY"));
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        expect(mockDelay).toHaveBeenCalledTimes(1);
        await expect(listFiles()).resolves.toEqual([ARCHIVED]);
    });

    it("shows the file again after three refused moves", async () => {
        refuseBetweenFolders("EACCES");
        await expect(retireYoutubeCopy(old)).resolves.toBe(false);
        expect(mockDelay).toHaveBeenCalledTimes(2);
        await expect(listFiles()).resolves.toEqual([SONG]);
        await expect(read(SONG)).resolves.toBe(digestOf(youtubeBytes));
    });

    it("accepts that an overlapping attempt moves the file first", async () => {
        const winner = ARCHIVED.replace(".mp3", " (1).mp3");
        jest.spyOn(fs, "rename").mockImplementation(async (from, to) => {
            // The other attempt acts between this one's check and its move.
            if (to === at(ARCHIVED)) await rename(from, at(winner));
            return rename(from, to);
        });
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        expect(mockDelay).not.toHaveBeenCalled();
        await expect(listFiles()).resolves.toEqual([winner]);
    });

    it("skips a name that an earlier attempt no longer uses", async () => {
        mockHeld.claims.push({
            path: "The National/Boxer/.soundspan-other",
            size: 1,
            modifiedMs: 1,
        });
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        await expect(listFiles()).resolves.toEqual([ARCHIVED]);
    });
});

/** Hold the old file under a private name, as an interrupted attempt does. */
async function holdFile(bytes = youtubeBytes): Promise<string> {
    const held = "The National/Boxer/.soundspan-held";
    await fs.rename(at(SONG), at(held));
    if (bytes !== youtubeBytes) await write(held, bytes);
    const { size, mtimeMs } = await fs.stat(at(held));
    mockHeld.claims.push({ path: held, size, modifiedMs: mtimeMs });
    return held;
}

describe("files that an interrupted attempt holds", () => {
    it("finishes the move of the inspected file", async () => {
        await holdFile();
        await expect(retireYoutubeCopy(old)).resolves.toBe(true);
        await expect(listFiles()).resolves.toEqual([ARCHIVED]);
    });

    it("gives a stranger's file its name back", async () => {
        await holdFile(curated);
        await retireYoutubeCopy(old);
        await expect(listFiles()).resolves.toEqual([SONG]);
        await expect(read(SONG)).resolves.toBe(digestOf(curated));
    });

    it("become visible on request, and only once", async () => {
        await holdFile();
        await expect(releaseClaims(old)).resolves.toEqual([SONG]);
        await expect(releaseClaims(old)).resolves.toEqual([]);
        await expect(listFiles()).resolves.toEqual([SONG]);
    });
});

describe("bringing the YouTube file back", () => {
    it("finds the file where it always was", async () => {
        await expect(restoreYoutubeCopy(old)).resolves.toBe(SONG);
        expect(mockHeld.claims).toEqual([]);
    });

    it("finds a held file under the visible name that it got", async () => {
        await holdFile();
        await write(SONG, curated);
        const restored = await restoreYoutubeCopy(old);
        expect(restored).toContain("(soundspan ");
        await expect(read(restored!)).resolves.toBe(digestOf(youtubeBytes));
        await expect(read(SONG)).resolves.toBe(digestOf(curated));
    });

    it("takes the file out of the hidden folder", async () => {
        await retireYoutubeCopy(old);
        await expect(restoreYoutubeCopy(old)).resolves.toBe(SONG);
        await expect(listFiles()).resolves.toEqual([SONG]);
        await expect(read(SONG)).resolves.toBe(digestOf(youtubeBytes));
    });

    it("does not take an empty reservation for the file", async () => {
        await retireYoutubeCopy(old);
        const unused = ARCHIVED.replace(".mp3", " (1).mp3");
        await write(unused, Buffer.alloc(0));
        mockHeld.archivePaths = [unused, ARCHIVED];
        await expect(restoreYoutubeCopy(old)).resolves.toBe(SONG);
        await expect(read(SONG)).resolves.toBe(digestOf(youtubeBytes));
    });

    it("restores the exact name on a union mount", async () => {
        await retireYoutubeCopy(old);
        refuseBetweenFolders("EXDEV");
        await expect(restoreYoutubeCopy(old)).resolves.toBe(SONG);
        await expect(read(SONG)).resolves.toBe(digestOf(youtubeBytes));
        await expect(read(ARCHIVED)).resolves.toBe(digestOf(youtubeBytes));
    });

    it("leaves the hidden file alone once the job has ended", async () => {
        await retireYoutubeCopy(old);
        mockJob.active = false;
        await expect(restoreYoutubeCopy(old)).resolves.toBeNull();
        await expect(listFiles()).resolves.toEqual([ARCHIVED]);
    });

    it("admits that the file is gone", async () => {
        await fs.unlink(at(SONG));
        await expect(restoreYoutubeCopy(old)).resolves.toBeNull();
    });
});
