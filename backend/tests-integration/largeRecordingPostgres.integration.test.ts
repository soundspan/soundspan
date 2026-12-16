import { mkdtemp, open, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { config } from "../src/config";
import { serveNativeLibraryTrack } from "../src/routes/library/libraryNativeTrackStream";
import { waitForOffsetSweepForTests } from "../src/services/audioStreaming";
import { MusicScannerService } from "../src/services/musicScanner";
import { loadPrismaLibraryTrackPage } from "../src/services/remoteLibrary/libraryTrackRows";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

// Exercise the real filesystem, scanner, PostgreSQL, library projection and HTTP path.
// Keep metadata, hashing and queue execution independent of the fixture length.
jest.mock(
    "p-queue",
    () =>
        class {
            add<T>(task: () => Promise<T>) {
                return task();
            }
            async onSizeLessThan() {}
            async onIdle() {}
        },
);
jest.mock("../src/utils/configValidator", () => ({
    resolveFfmpegBinaryPath: () => "fixture",
    inspectFfmpegVersion: jest.fn(),
}));
jest.mock("../src/services/artistCountsService", () => ({
    updateArtistCountsInBatches: async () => undefined,
}));
jest.mock("../src/services/searchCacheVersion", () => ({
    bumpSearchCacheVersion: async () => undefined,
}));
jest.mock("../src/services/metadata/albumCoverResolver", () => ({
    resolveAlbumCover: jest.fn(),
}));
jest.mock("../src/services/coverArtExtractor", () => ({
    CoverArtExtractor: jest.fn(),
}));
jest.mock("../src/services/trackMappingService", () => ({
    trackMappingService: { createMapping: jest.fn() },
}));
jest.mock("../src/services/audioHash", () => ({
    computeAudioStreamHash: async () => "sha256:" + "a1".repeat(32),
}));
jest.mock("music-metadata", () => ({
    parseFile: () => mockReadTags(),
}));

const url = process.env.INTEGRATION_DATABASE_URL;
const database = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && database ? describe : describe.skip;
const filename = "concert.wav";
const seekOffset = 2_147_483_648 + 64;
const sample = Buffer.from([0x10, 0x00, 0xe0, 0xff]);
const fileSize = seekOffset + 4096;
const modified = new Date("2025-03-02T12:00:00Z");
const mockReadTags = jest.fn(async () => ({
    common: {
        title: "Concert",
        trackNumber: 1,
        album: "Recording",
        albumArtist: "Ensemble",
    },
    format: { duration: (fileSize - 44) / 176400, codec: "PCM" },
}));

function waveHeader(size: number) {
    const header = Buffer.alloc(44);
    header.write("RIFF");
    header.writeUInt32LE(size - 8, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(44100, 24);
    header.writeUInt32LE(176400, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(size - 44, 40);
    return header;
}

async function writeRecording(root: string, size: number) {
    const path = join(root, filename);
    const file = await open(path, "w");
    try {
        await file.truncate(size);
        expect(
            (await file.write(waveHeader(size), 0, 44, 0)).bytesWritten,
        ).toBe(44);
        expect(
            (await file.write(sample, 0, sample.length, seekOffset))
                .bytesWritten,
        ).toBe(sample.length);
    } finally {
        await file.close();
    }
    await utimes(path, modified, modified);
}

async function storedRecording() {
    return prisma.track.findUniqueOrThrow({ where: { filePath: filename } });
}

async function seekRecording() {
    const track = await storedRecording();
    const app = express();
    app.get("/", (req, res) =>
        serveNativeLibraryTrack({
            req,
            res,
            track,
            requestedQuality: "original",
        }),
    );
    const end = seekOffset + sample.length - 1;
    const result = await request(app)
        .get("/")
        .set("Range", `bytes=${seekOffset}-${end}`)
        .responseType("arraybuffer")
        .timeout(5000);
    expect(result.status).toBe(206);
    expect(result.headers["content-range"]).toBe(
        `bytes ${seekOffset}-${end}/${fileSize}`,
    );
    expect(result.headers["content-length"]).toBe("4");
    expect(Buffer.isBuffer(result.body) && result.body.equals(sample)).toBe(
        true,
    );
}

async function assertVisibleSize(id: string, size: number) {
    const page = await loadPrismaLibraryTrackPage({
        origin: "all",
        sortBy: "title",
        limit: 2,
        offset: 0,
    });
    expect(JSON.parse(JSON.stringify(page))).toMatchObject({
        total: 1,
        tracks: [{ id, fileSize: size }],
    });
}

suite("large recordings", () => {
    let root: string;
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !database || !process.env.DATABASE_URL)
            throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, database);
        await applyScaleMigrations(process.env.DATABASE_URL);
        await prisma.systemSettings.upsert({
            where: { id: "default" },
            create: { discNoBackfillDone: true },
            update: { discNoBackfillDone: true },
        });
        root = await mkdtemp(join(tmpdir(), "soundspan-recording-"));
        jest.spyOn(config, "music", "get").mockReturnValue({
            musicPath: root,
            transcodeCachePath: join(root, "cache"),
            transcodeCacheMaxGb: 1,
        });
    });
    afterAll(async () => {
        jest.restoreAllMocks();
        await waitForOffsetSweepForTests();
        await prisma.$disconnect();
        if (admin && database) await dropScaleDatabase(admin, database);
        if (root) await rm(root, { recursive: true, force: true });
    });

    it("scans a sparse PCM file, seeks past 2 GiB and retains the id across rescans", async () => {
        await writeRecording(root, fileSize);
        const scanner = new MusicScannerService();
        expect(await scanner.scanLibrary(root)).toMatchObject({
            errors: [],
            tracksAdded: 1,
        });
        const { id, fileSize: stored } = await storedRecording();
        expect(stored).toBe(BigInt(fileSize));
        await assertVisibleSize(id, fileSize);
        await seekRecording();
        expect(await scanner.scanLibrary(root)).toMatchObject({
            errors: [],
            tracksAdded: 0,
            tracksUpdated: 0,
        });
        expect(mockReadTags).toHaveBeenCalledTimes(1);
        await writeRecording(root, fileSize + 4);
        expect(await scanner.scanLibrary(root)).toMatchObject({
            errors: [],
            tracksAdded: 0,
            tracksUpdated: 1,
        });
        expect(await storedRecording()).toMatchObject({
            id,
            fileSize: BigInt(fileSize + 4),
        });
        await assertVisibleSize(id, fileSize + 4);
        expect(mockReadTags).toHaveBeenCalledTimes(2);
    });
});
