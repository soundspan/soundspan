const mockSaveSong = jest.fn();
const mockDownloadTrack = jest.fn();
const mockScanAdd = jest.fn();
const mockGetJob = jest.fn();
const mockRename = jest.fn();
const mockLink = jest.fn();
jest.mock("node:fs", () => {
    const real = jest.requireActual("node:fs");
    return {
        ...real,
        promises: {
            ...real.promises,
            rename: (from: string, to: string) =>
                mockRename(from, to, real.promises.rename),
            link: (from: string, to: string) =>
                mockLink(from, to, real.promises.link),
        },
    };
});
jest.mock("../src/services/tidal", () => ({
    tidalService: { saveSong: mockSaveSong, downloadTrack: mockDownloadTrack },
}));
jest.mock("../src/workers/queues", () => ({
    songDownloadQueue: { add: jest.fn(async () => ({})), getJob: mockGetJob },
    scanQueue: { add: mockScanAdd },
    queues: [],
}));
jest.mock("../src/services/metadata/albumCoverResolver", () => ({
    resolveAlbumCover: async () => null,
}));

import { chmod, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Job } from "bull";
import type { Client } from "pg";
import { config } from "../src/config";
import {
    flacFile,
    mp3File,
} from "../src/services/__tests__/support/audioFixtures";
import { TidalTrackRefusedError } from "../src/services/download/tidalTrackTransfer";
import { MusicScannerService } from "../src/services/musicScanner";
import { staleJobCleanupService } from "../src/services/staleJobCleanup";
import { recoverSongDownloads } from "../src/services/songDownload/songDownloadQueueService";
import { saveFinishedPlay } from "../src/services/songSave/saveDecision";
import { repointTrack } from "../src/services/songUpgrade/trackRepoint";
import { lookUpLibraryFile } from "../src/services/libraryFile";
import { prisma } from "../src/utils/db";
import {
    finalizeSongDownloadFailure,
    processSongDownload,
} from "../src/workers/processors/songDownloadProcessor";
import { processRequestFulfillmentBatch } from "../src/workers/processors/requestFulfillmentProcessor";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";
import {
    clearLibrary,
    configureSaving,
    createLibrary,
    LISTENERS,
    listLibraryFiles,
    playTidalSong,
    scanEverything,
    seedUsers,
    SONG,
    TIDAL_PATH,
    writeLibraryFile,
    YOUTUBE_IDENTITY,
    YOUTUBE_PATH,
} from "./songSaveFixtures";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const [listener] = LISTENERS;
const youtubeBytes = mp3File({ ...SONG, comment: YOUTUBE_IDENTITY });
const tidalBytes = flacFile({ ...SONG, comment: "tidal:42" });
const REPLACED_PATH = `.soundspan-replaced/${YOUTUBE_PATH}`;
type Row = Awaited<ReturnType<typeof prisma.track.findFirstOrThrow>>;

/** Behave like the sidecar: file the song, or report the file in its place. */
function fileTidalSong(bytes = tidalBytes) {
    mockSaveSong.mockImplementation(async () => {
        const kept = (await listLibraryFiles()).includes(TIDAL_PATH);
        if (!kept) await writeLibraryFile(TIDAL_PATH, bytes);
        return {
            relativePath: TIDAL_PATH,
            existingFile: kept ? "same_track" : null,
            quality: kept ? null : "LOSSLESS",
        };
    });
}

function runJob(jobId: string): Promise<void> {
    return processSongDownload({
        data: { jobId },
        discard: jest.fn(),
    } as unknown as Job<unknown>);
}

const findJob = () => prisma.downloadJob.findFirstOrThrow();
const readLibrary = (path: string) =>
    readFile(join(config.music.musicPath, path));

/** Index the YouTube copy and decide to upgrade it. */
async function startUpgrade(): Promise<{ jobId: string; track: Row }> {
    await writeLibraryFile(YOUTUBE_PATH, youtubeBytes);
    await scanEverything();
    const track = await prisma.track.findFirstOrThrow();
    const play = await playTidalSong(listener);
    await expect(saveFinishedPlay(play)).resolves.toMatchObject({
        outcome: "upgrade",
    });
    return { jobId: (await findJob()).id, track };
}

/** The YouTube copy still plays, and nothing in the library moved. */
async function expectYoutubeCopyKept(track: Row): Promise<void> {
    await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(youtubeBytes);
    await expect(
        prisma.track.findUnique({ where: { id: track.id } }),
    ).resolves.toMatchObject({ filePath: YOUTUBE_PATH, removedAt: null });
    expect(
        (await listLibraryFiles()).filter((file) =>
            file.startsWith(".soundspan-replaced"),
        ),
    ).toEqual([]);
}

/** One track, on the TIDAL file, with the YouTube file kept out of sight. */
async function expectReplaced(track: Row): Promise<void> {
    await expect(prisma.track.findMany()).resolves.toEqual([
        expect.objectContaining({ id: track.id, filePath: TIDAL_PATH }),
    ]);
    await expect(listLibraryFiles()).resolves.toEqual([
        REPLACED_PATH,
        TIDAL_PATH,
    ]);
    await expect(readLibrary(REPLACED_PATH)).resolves.toEqual(youtubeBytes);
    await expect(readLibrary(TIDAL_PATH)).resolves.toEqual(tidalBytes);
}

async function seedDerivedData(trackId: string): Promise<void> {
    await prisma.track.update({
        where: { id: trackId },
        data: {
            audioHash: null,
            analysisStatus: "completed",
            analyzedAt: new Date(),
            loudnessLufs: -9,
            truePeakDb: -1,
            vibeAnalysisStatus: "completed",
        },
    });
    await prisma.$executeRaw`
        INSERT INTO track_embeddings (track_id, space_id, embedding)
        SELECT ${trackId}, id, array_fill(0.1::real, ARRAY[512])::vector
        FROM embedding_spaces LIMIT 1
    `;
    await expect(prisma.trackEmbedding.count()).resolves.toBe(1);
    await prisma.likedTrack.create({ data: { userId: listener, trackId } });
    await prisma.transcodedFile.create({
        data: {
            trackId,
            quality: "medium",
            cachePath: "old.mp3",
            cacheSize: 1,
            sourceModified: new Date(),
        },
    });
}

function replacementTests() {
    it("moves the track to the TIDAL file and hides the YouTube file", async () => {
        const { jobId, track } = await startUpgrade();

        await runJob(jobId);

        expect(mockSaveSong).toHaveBeenCalledWith(42, {
            requireLossless: true,
        });
        expect(mockDownloadTrack).not.toHaveBeenCalled();
        await expectReplaced(track);
        await expect(findJob()).resolves.toMatchObject({
            status: "completed",
            metadata: {
                replacementPath: TIDAL_PATH,
                replacedFilePath: REPLACED_PATH,
                statusText: "Replaced the YouTube copy",
            },
        });
        expect(mockScanAdd).toHaveBeenCalledWith(
            "scan",
            expect.objectContaining({
                paths: [TIDAL_PATH],
                intoLibrary: true,
            }),
            expect.anything(),
        );
        await processRequestFulfillmentBatch();
        await expect(prisma.musicRequest.findFirst()).resolves.toMatchObject({
            status: "fulfilled",
        });
        await expect(prisma.notification.count()).resolves.toBe(0);
    });

    it("drops everything derived from the old audio and keeps the likes", async () => {
        const { jobId, track } = await startUpgrade();
        await seedDerivedData(track.id);

        await runJob(jobId);
        await new MusicScannerService().scanKnownFiles(config.music.musicPath, [
            TIDAL_PATH,
        ]);

        await expect(
            prisma.track.findUnique({ where: { id: track.id } }),
        ).resolves.toMatchObject({
            filePath: TIDAL_PATH,
            fileSize: BigInt(tidalBytes.length),
            mime: "FLAC",
            analysisStatus: "pending",
            analyzedAt: null,
            loudnessLufs: null,
            truePeakDb: null,
            vibeAnalysisStatus: "pending",
        });
        const { fileModified } = await prisma.track.findFirstOrThrow();
        expect(fileModified.getTime()).toBeGreaterThan(0);
        await expect(prisma.trackEmbedding.count()).resolves.toBe(0);
        await expect(prisma.transcodedFile.count()).resolves.toBe(0);
        await expect(prisma.likedTrack.findMany()).resolves.toMatchObject([
            { userId: listener, trackId: track.id },
        ]);
    });

    it("stays replaced after full scans, which never see the hidden folder", async () => {
        const { jobId, track } = await startUpgrade();
        await runJob(jobId);
        await scanEverything();
        await scanEverything();
        await expectReplaced(track);
        await expect(
            prisma.track.findUnique({ where: { id: track.id } }),
        ).resolves.toMatchObject({ removedAt: null, mime: "FLAC" });
        await expect(
            new MusicScannerService().scanKnownFiles(config.music.musicPath, [
                REPLACED_PATH,
            ]),
        ).rejects.toThrow("not an audio file in the library");
    });

    it("never overwrites an earlier replaced file", async () => {
        const earlier = Buffer.from("earlier");
        await writeLibraryFile(REPLACED_PATH, earlier);
        const { jobId } = await startUpgrade();
        await runJob(jobId);
        await expect(readLibrary(REPLACED_PATH)).resolves.toEqual(earlier);
        await expect(
            readLibrary(REPLACED_PATH.replace(".mp3", " (1).mp3")),
        ).resolves.toEqual(youtubeBytes);
    });

    it("copies the file when the mount refuses a rename", async () => {
        const { jobId, track } = await startUpgrade();
        mockRename.mockImplementation((from, to, rename) =>
            dirname(from) !== dirname(to)
                ? Promise.reject(Object.assign(new Error(), { code: "EXDEV" }))
                : rename(from, to),
        );
        await runJob(jobId);
        await expectReplaced(track);
    });

    it("keeps both files and says so when the move keeps failing", async () => {
        const { jobId, track } = await startUpgrade();
        mockRename.mockRejectedValue(
            Object.assign(new Error(), { code: "EACCES" }),
        );
        await runJob(jobId);
        await expect(listLibraryFiles()).resolves.toEqual([
            TIDAL_PATH,
            YOUTUBE_PATH,
        ]);
        await expect(
            prisma.track.findUnique({ where: { id: track.id } }),
        ).resolves.toMatchObject({ filePath: TIDAL_PATH });
        await expect(findJob()).resolves.toMatchObject({
            status: "completed",
            metadata: {
                statusText:
                    "Replaced the YouTube copy, but its file could not be moved",
            },
        });
    });
}

/** Act on the disk just before the old file gets its private name. */
function beforeClaim(act: () => Promise<unknown>) {
    mockRename.mockImplementation(async (from, to, move) => {
        if (from.endsWith(YOUTUBE_PATH)) await act();
        return move(from, to);
    });
}

function swappedFileTests() {
    const curated = mp3File({ ...SONG, seed: 5 });
    const visibleFiles = async () =>
        (await listLibraryFiles()).filter((file) => !file.startsWith("."));

    it("gives a curated file its name back when it arrives at the last moment", async () => {
        const { jobId } = await startUpgrade();
        beforeClaim(() => writeLibraryFile(YOUTUBE_PATH, curated));
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(curated);
        await expect(listLibraryFiles()).resolves.toEqual([
            TIDAL_PATH,
            YOUTUBE_PATH,
        ]);
    });

    it("keeps a curated file on a union mount too", async () => {
        const { jobId } = await startUpgrade();
        mockRename.mockImplementation(async (from, to, move) => {
            if (from.endsWith(YOUTUBE_PATH))
                await writeLibraryFile(YOUTUBE_PATH, curated);
            if (dirname(from) !== dirname(to))
                throw Object.assign(new Error(), { code: "EXDEV" });
            return move(from, to);
        });
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(curated);
    });

    it.each([
        ["refuses hard links", "EPERM"],
        ["has no hard links", "ENOTSUP"],
    ])("leaves everything alone when the folder %s", async (_case, code) => {
        const { jobId, track } = await startUpgrade();
        mockLink.mockRejectedValue(Object.assign(new Error(), { code }));
        beforeClaim(() => writeLibraryFile(YOUTUBE_PATH, curated));
        await runJob(jobId);
        expect(mockSaveSong).not.toHaveBeenCalled();
        await expectYoutubeCopyKept(track);
        await expect(listLibraryFiles()).resolves.toEqual([YOUTUBE_PATH]);
    });

    it("does not trust links that replace a taken name", async () => {
        const { jobId, track } = await startUpgrade();
        mockLink.mockResolvedValue(undefined);
        await runJob(jobId);
        expect(mockSaveSong).not.toHaveBeenCalled();
        await expectYoutubeCopyKept(track);
    });

    it("keeps two curated files when the name is taken again", async () => {
        const { jobId } = await startUpgrade();
        const second = mp3File({ ...SONG, seed: 6 });
        mockRename.mockImplementation(async (from, to, move) => {
            if (!from.endsWith(YOUTUBE_PATH)) return move(from, to);
            await writeLibraryFile(YOUTUBE_PATH, curated);
            await move(from, to);
            await writeLibraryFile(YOUTUBE_PATH, second);
        });
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(second);
        const renamed = (await visibleFiles()).find((file) =>
            file.includes("(soundspan "),
        );
        expect(renamed).toMatch(/^The National\/Boxer\/01\. Fake Empire \(/);
        await expect(readLibrary(renamed!)).resolves.toEqual(curated);
    });

    it("spares another YouTube recording that took the old path", async () => {
        const { jobId } = await startUpgrade();
        const other = mp3File({
            ...SONG,
            title: "Another Song",
            comment: "ytmusic:otherVideo1",
        });
        beforeClaim(() => writeLibraryFile(YOUTUBE_PATH, other));
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(other);
    });

    it("puts the YouTube file back when the hidden folder refuses it", async () => {
        const { jobId } = await startUpgrade();
        mockRename.mockImplementation((from, to, move) =>
            dirname(from) !== dirname(to)
                ? Promise.reject(Object.assign(new Error(), { code: "EACCES" }))
                : move(from, to),
        );
        await runJob(jobId);
        await expect(listLibraryFiles()).resolves.toEqual([
            TIDAL_PATH,
            YOUTUBE_PATH,
        ]);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(youtubeBytes);
    });
}

function refusalTests() {
    it("keeps the YouTube copy when TIDAL has nothing lossless", async () => {
        const { jobId, track } = await startUpgrade();
        mockSaveSong.mockRejectedValue(
            new TidalTrackRefusedError("lossless_unavailable"),
        );
        await runJob(jobId);
        await expectYoutubeCopyKept(track);
        await expect(findJob()).resolves.toMatchObject({ status: "completed" });
    });

    it("keeps everything when a stranger's file has the TIDAL path", async () => {
        const { jobId, track } = await startUpgrade();
        const stranger = Buffer.from("curated");
        await writeLibraryFile(TIDAL_PATH, stranger);
        mockSaveSong.mockResolvedValue({
            relativePath: TIDAL_PATH,
            existingFile: "other_file",
            quality: null,
        });
        await runJob(jobId);
        await expectYoutubeCopyKept(track);
        await expect(readLibrary(TIDAL_PATH)).resolves.toEqual(stranger);
        expect(mockScanAdd).not.toHaveBeenCalled();
    });

    it.each([
        ["was retagged", mp3File(SONG)],
        ["became lossless", flacFile({ ...SONG, comment: YOUTUBE_IDENTITY })],
    ])("does not download when the old file %s", async (_case, bytes) => {
        const { jobId } = await startUpgrade();
        await writeLibraryFile(YOUTUBE_PATH, bytes);
        await runJob(jobId);
        expect(mockSaveSong).not.toHaveBeenCalled();
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(bytes);
        await expect(findJob()).resolves.toMatchObject({ status: "completed" });
    });

    it("does not download when the old file's folder is read-only", async () => {
        const { jobId, track } = await startUpgrade();
        const folder = join(config.music.musicPath, YOUTUBE_PATH, "..");
        await chmod(folder, 0o555);
        try {
            await runJob(jobId);
        } finally {
            await chmod(folder, 0o755);
        }
        expect(mockSaveSong).not.toHaveBeenCalled();
        await expectYoutubeCopyKept(track);
    });

    it("does not touch a file that somebody replaced during the download", async () => {
        const { jobId } = await startUpgrade();
        const curated = mp3File({ ...SONG, seed: 9 });
        mockSaveSong.mockImplementation(async () => {
            await writeLibraryFile(TIDAL_PATH, tidalBytes);
            await writeLibraryFile(YOUTUBE_PATH, curated);
            return {
                relativePath: TIDAL_PATH,
                existingFile: null,
                quality: "LOSSLESS",
            };
        });
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(curated);
        await expect(prisma.track.findFirst()).resolves.toMatchObject({
            filePath: YOUTUBE_PATH,
        });
    });

    it.each([
        ["is lossy", mp3File({ ...SONG, comment: "tidal:42" })],
        [
            "is performed by somebody else",
            flacFile({
                ...SONG,
                comment: "tidal:42",
                albumArtist: SONG.artist,
                artist: "Somebody Else",
            }),
        ],
        ["is another track", flacFile({ ...SONG, comment: "tidal:43" })],
        [
            "is cut short",
            flacFile({ ...SONG, comment: "tidal:42", seconds: 30 }),
        ],
        [
            "is a live version",
            flacFile({
                ...SONG,
                comment: "tidal:42",
                title: `${SONG.title} (Live)`,
            }),
        ],
        ["cannot be read", Buffer.from("broken")],
    ])("keeps the YouTube copy when the new file %s", async (_case, bytes) => {
        const { jobId, track } = await startUpgrade();
        fileTidalSong(bytes);
        await runJob(jobId);
        await expectYoutubeCopyKept(track);
        await expect(findJob()).resolves.toMatchObject({ status: "completed" });
    });

    it("keeps both when a scan has already indexed the new file", async () => {
        const { jobId, track } = await startUpgrade();
        mockSaveSong.mockImplementation(async () => {
            await writeLibraryFile(TIDAL_PATH, tidalBytes);
            await scanEverything();
            return {
                relativePath: TIDAL_PATH,
                existingFile: null,
                quality: "LOSSLESS",
            };
        });
        await runJob(jobId);
        await expectYoutubeCopyKept(track);
        await expect(prisma.track.count()).resolves.toBe(2);
        await expect(findJob()).resolves.toMatchObject({ status: "completed" });
    });

    it("reports an occupied path instead of failing", async () => {
        const { track } = await startUpgrade();
        await writeLibraryFile(TIDAL_PATH, tidalBytes);
        await scanEverything();
        const lookup = await lookUpLibraryFile(
            config.music.musicPath,
            TIDAL_PATH,
        );
        if (lookup.kind !== "file") throw new Error("Missing fixture");
        await expect(
            repointTrack({
                trackId: track.id,
                oldPath: YOUTUBE_PATH,
                newFile: lookup.file,
                formatLabel: "FLAC",
            }),
        ).resolves.toBe("occupied");
        await expectYoutubeCopyKept(track);
    });
}

function redeliveryTests() {
    async function failOnce(jobId: string, step: jest.Mock) {
        step.mockRejectedValueOnce(new Error("worker lost"));
        await expect(runJob(jobId)).rejects.toThrow("worker lost");
        await expect(findJob()).resolves.toMatchObject({
            status: "processing",
        });
    }

    it("resumes after the track has moved to the new file", async () => {
        const { jobId, track } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        await runJob(jobId);
        expect(mockSaveSong).toHaveBeenCalledTimes(1);
        await expectReplaced(track);
        await expect(findJob()).resolves.toMatchObject({
            status: "completed",
            metadata: { replacedFilePath: REPLACED_PATH },
        });
    });

    it("moves the YouTube file when a crash left it behind", async () => {
        const { jobId, track } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        // The state right after the track moved and before its old file did.
        await writeLibraryFile(YOUTUBE_PATH, youtubeBytes);
        await runJob(jobId);
        await expect(listLibraryFiles()).resolves.toEqual([
            REPLACED_PATH.replace(".mp3", " (1).mp3"),
            REPLACED_PATH,
            TIDAL_PATH,
        ]);
        await expect(prisma.track.findMany()).resolves.toEqual([
            expect.objectContaining({ id: track.id, filePath: TIDAL_PATH }),
        ]);
    });

    it.each([
        ["artist", { artist: "Somebody Else" }],
        ["album", { album: "Another Album" }],
    ])("leaves a file with another %s at the old path", async (_tag, tags) => {
        const { jobId } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        const other = mp3File({ ...SONG, ...tags, comment: YOUTUBE_IDENTITY });
        await writeLibraryFile(YOUTUBE_PATH, other);
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(other);
    });

    it("leaves another YouTube download of the song at the old path", async () => {
        const { jobId } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        const other = mp3File({ ...SONG, comment: "ytmusic:otherVideo1" });
        await writeLibraryFile(YOUTUBE_PATH, other);
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(other);
    });

    it("leaves a new file at the old path when a repeated attempt runs", async () => {
        const { jobId } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        const curated = mp3File({ ...SONG, seed: 7 });
        await writeLibraryFile(YOUTUBE_PATH, curated);
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(curated);
        await expect(readLibrary(REPLACED_PATH)).resolves.toEqual(youtubeBytes);
    });

    /** Leave the disk and the job as a crash right after the claim would. */
    async function crashAfterClaim(jobId: string, bytes = youtubeBytes) {
        await failOnce(jobId, mockScanAdd);
        const claims = (await findJob()).metadata as unknown as {
            claims: Array<{ path: string }>;
        };
        const held = claims.claims[0].path;
        const root = config.music.musicPath;
        await rename(join(root, REPLACED_PATH), join(root, held));
        if (bytes !== youtubeBytes) await writeLibraryFile(held, bytes);
        return held;
    }

    it("resumes from the private name after a crash", async () => {
        const { jobId, track } = await startUpgrade();
        await crashAfterClaim(jobId);
        await runJob(jobId);
        await expectReplaced(track);
    });

    it("gives a stranger's file its name back after a crash", async () => {
        const { jobId } = await startUpgrade();
        const curated = mp3File({ ...SONG, seed: 8 });
        await crashAfterClaim(jobId, curated);
        await runJob(jobId);
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(curated);
    });

    it("finds the YouTube file after a crash right after its last move", async () => {
        const { jobId, track } = await startUpgrade();
        mockRename.mockImplementation(async (from, to, move) => {
            await move(from, to);
            if (!to.endsWith(REPLACED_PATH)) return;
            // The process ends here, before anything else is saved.
            mockRename.mockImplementation((...args) =>
                args[2](args[0], args[1]),
            );
            throw Object.assign(new Error("worker lost"), { code: "ENOENT" });
        });
        await failOnce(jobId, mockScanAdd);
        const { metadata } = await findJob();
        expect(metadata).not.toHaveProperty("replacedFilePath");
        await rm(join(config.music.musicPath, TIDAL_PATH));

        await expect(runJob(jobId)).rejects.toMatchObject({
            failure: "The TIDAL file disappeared",
        });
        await expectYoutubeCopyKept(track);
    });

    /** End the process right after the archived file got its private name. */
    async function crashDuringRestore(jobId: string) {
        await failOnce(jobId, mockScanAdd);
        await rm(join(config.music.musicPath, TIDAL_PATH));
        mockRename.mockImplementationOnce(async (from, to, move) => {
            await move(from, to);
            throw new Error("worker lost");
        });
        await expect(runJob(jobId)).rejects.toThrow("worker lost");
        const files = await listLibraryFiles();
        expect(files).toHaveLength(1);
        expect(files[0]).toContain("/.soundspan-");
    }

    it("resumes a restore that ended at the private name", async () => {
        const { jobId, track } = await startUpgrade();
        await crashDuringRestore(jobId);
        await expect(runJob(jobId)).rejects.toMatchObject({
            failure: "The TIDAL file disappeared",
        });
        await expectYoutubeCopyKept(track);
    });

    it("shows a half-restored file when the job fails for good", async () => {
        const { jobId } = await startUpgrade();
        await crashDuringRestore(jobId);
        await finalizeSongDownloadFailure(
            { data: { jobId } } as unknown as Job<unknown>,
            new Error("lost"),
        );
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(youtubeBytes);
    });

    it("leaves a held song job to its own recovery during stale cleanup", async () => {
        const { jobId } = await startUpgrade();
        await crashAfterClaim(jobId);
        const others = [
            { id: "album-queue", metadata: { queuedVia: "album-queue" } },
            { id: "no-metadata" },
            { id: "no-queue", metadata: { artistName: "A" } },
        ];
        await prisma.downloadJob.createMany({
            data: others.map((row) => ({
                ...row,
                userId: listener,
                subject: "Old",
                type: "album",
                targetMbid: row.id,
                status: "processing",
            })),
        });
        await prisma.downloadJob.updateMany({
            data: { createdAt: new Date(Date.now() - 3 * 3_600_000) },
        });

        const { downloadJobs } = await staleJobCleanupService.cleanupAll();

        expect(downloadJobs.ids.sort()).toEqual(others.map(({ id }) => id));
        await expect(
            prisma.downloadJob.findUnique({ where: { id: jobId } }),
        ).resolves.toMatchObject({ status: "processing" });
    });

    it("does not take an empty reservation for the YouTube file", async () => {
        const { jobId, track } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        const { metadata } = await findJob();
        const unused = REPLACED_PATH.replace(".mp3", " (1).mp3");
        await writeLibraryFile(unused, Buffer.alloc(0));
        await prisma.downloadJob.updateMany({
            data: {
                metadata: {
                    ...(metadata as object),
                    archivePaths: [unused, REPLACED_PATH],
                },
            },
        });
        await rm(join(config.music.musicPath, TIDAL_PATH));
        await expect(runJob(jobId)).rejects.toThrow();
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(youtubeBytes);
        await expect(
            prisma.track.findUnique({ where: { id: track.id } }),
        ).resolves.toMatchObject({ filePath: YOUTUBE_PATH });
    });

    it("restores the exact name on a union mount", async () => {
        const { jobId } = await startUpgrade();
        await failOnce(jobId, mockScanAdd);
        await rm(join(config.music.musicPath, TIDAL_PATH));
        const refuseAcross = (
            from: string,
            to: string,
            act: (from: string, to: string) => Promise<void>,
        ) =>
            dirname(from) !== dirname(to)
                ? Promise.reject(Object.assign(new Error(), { code: "EXDEV" }))
                : act(from, to);
        mockRename.mockImplementation(refuseAcross);
        mockLink.mockImplementation(refuseAcross);
        await expect(runJob(jobId)).rejects.toThrow();
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(youtubeBytes);
    });

    describe("recovery of an exhausted Bull job", () => {
        const sweep = () =>
            recoverSongDownloads(new Date(Date.now() + 6 * 60_000));
        const remove = jest.fn(async () => undefined);
        beforeEach(() => {
            remove.mockClear();
            mockGetJob.mockResolvedValue({
                getState: async () => "failed",
                remove,
            });
        });

        it("shows a held file before it fails the row", async () => {
            const { jobId } = await startUpgrade();
            await crashAfterClaim(jobId);
            await sweep();
            await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(
                youtubeBytes,
            );
            await expect(findJob()).resolves.toMatchObject({
                status: "failed",
                error: "Download failed",
            });
            expect(remove).toHaveBeenCalledTimes(1);
        });

        it("tries again later when the file cannot be shown", async () => {
            const { jobId } = await startUpgrade();
            await crashAfterClaim(jobId);
            const denied = Object.assign(new Error(), { code: "EIO" });
            mockLink.mockRejectedValue(denied);
            mockRename.mockRejectedValue(denied);
            await sweep();
            await expect(findJob()).resolves.toMatchObject({
                status: "processing",
            });
            expect(remove).not.toHaveBeenCalled();

            mockLink.mockImplementation((from, to, link) => link(from, to));
            await sweep();
            await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(
                youtubeBytes,
            );
            await expect(findJob()).resolves.toMatchObject({
                status: "failed",
            });
        });
    });

    it("shows a held file again when the job fails for good", async () => {
        const { jobId } = await startUpgrade();
        await crashAfterClaim(jobId);
        await finalizeSongDownloadFailure(
            { data: { jobId } } as unknown as Job<unknown>,
            new Error("lost"),
        );
        await expect(readLibrary(YOUTUBE_PATH)).resolves.toEqual(youtubeBytes);
        await expect(findJob()).resolves.toMatchObject({ status: "failed" });
    });

    it.each(["hidden folder", "private name"])(
        "plays the YouTube file again when the new file is gone (%s)",
        async (place) => {
            const { jobId, track } = await startUpgrade();
            if (place === "private name") await crashAfterClaim(jobId);
            else await failOnce(jobId, mockScanAdd);
            await rm(join(config.music.musicPath, TIDAL_PATH));

            await expect(runJob(jobId)).rejects.toMatchObject({
                failure: "The TIDAL file disappeared",
                retryable: true,
            });
            await expectYoutubeCopyKept(track);

            // The next attempt downloads the song again.
            await runJob(jobId);
            await expectReplaced(track);
        },
    );

    it("keeps both when somebody changed the new file meanwhile", async () => {
        const { jobId, track } = await startUpgrade();
        await crashAfterClaim(jobId);
        const retagged = flacFile({ ...SONG, seed: 3 });
        await writeLibraryFile(TIDAL_PATH, retagged);
        await runJob(jobId);
        await expect(listLibraryFiles()).resolves.toEqual([
            TIDAL_PATH,
            YOUTUBE_PATH,
        ]);
        await expect(
            prisma.track.findUnique({ where: { id: track.id } }),
        ).resolves.toMatchObject({ filePath: TIDAL_PATH });
        await expect(readLibrary(TIDAL_PATH)).resolves.toEqual(retagged);
    });

    it("resumes after a download that was never recorded", async () => {
        const { jobId, track } = await startUpgrade();
        await writeLibraryFile(TIDAL_PATH, tidalBytes);
        await runJob(jobId);
        await expectReplaced(track);
    });

    it.each([1, 2, 3, 4, 5])(
        "ends in one state when two attempts overlap (run %i)",
        async () => {
            const { jobId, track } = await startUpgrade();
            await Promise.all([runJob(jobId), runJob(jobId)]);
            await expectReplaced(track);
            await expect(findJob()).resolves.toMatchObject({
                status: "completed",
                metadata: { statusText: "Replaced the YouTube copy" },
            });
        },
    );
}

describeWithPostgres("replacing YouTube copies on PostgreSQL", () => {
    let admin: Client | undefined;
    let root: string;

    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("PostgreSQL integration environment is missing");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await seedUsers();
    });
    beforeEach(async () => {
        mockScanAdd.mockReset().mockResolvedValue({});
        mockSaveSong.mockReset();
        mockRename
            .mockReset()
            .mockImplementation((from, to, rename) => rename(from, to));
        mockLink
            .mockReset()
            .mockImplementation((from, to, link) => link(from, to));
        fileTidalSong();
        root = await createLibrary();
        await configureSaving();
    });
    afterEach(() => clearLibrary(root));
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    describe("replacement", replacementTests);
    describe("doubtful cases", refusalTests);
    describe("files that change at the last moment", swappedFileTests);
    describe("repeated attempts", redeliveryTests);
});
