import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
    mkdtemp,
    readFile,
    readdir,
    rm,
    symlink,
    truncate,
    unlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { config } from "../src/config";
import { serveNativeLibraryTrack } from "../src/routes/library/libraryNativeTrackStream";
import {
    AudioStreamingService,
    waitForOffsetSweepForTests,
} from "../src/services/audioStreaming";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

// The integration runner uses CommonJS. Queue limits have separate service tests.
jest.mock(
    "p-queue",
    () =>
        class {
            add<T>(task: () => Promise<T>) {
                return task();
            }
        },
);
jest.mock("../src/utils/configValidator", () => ({
    resolveFfmpegBinaryPath: () => "fixture",
    inspectFfmpegVersion: jest.fn(),
}));
jest.mock(
    "music-metadata",
    () => ({
        parseFile: async () => ({ format: { bitrate: 512000 } }),
    }),
    { virtual: true },
);
jest.mock("fluent-ffmpeg", () =>
    Object.assign((source: string) => new MockEncoder(source), {
        setFfmpegPath: jest.fn(),
    }),
);

const encode = jest.fn<Promise<void>, [string, string]>();
class MockEncoder extends EventEmitter {
    constructor(private readonly source: string) {
        super();
    }
    audioBitrate() {
        return this;
    }
    audioCodec() {
        return this;
    }
    format() {
        return this;
    }
    save(output: string) {
        void encode(this.source, output).then(
            () => this.emit("end"),
            (error: unknown) => this.emit("error", error),
        );
    }
}

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const trackId = "local";
const quality = "medium";
const catalogTime = new Date("2024-01-01T00:00:00Z");
const date = new Date("2025-03-01T00:00:00Z");
const where = { trackId_quality: { trackId, quality } };

let root: string;
let cache: string;
let source: string;
let service: AudioStreamingService;

async function replace(bytes: string, time = date) {
    await writeFile(source, bytes);
    await utimes(source, time, time);
}

function load() {
    return service.getStreamFilePath(trackId, quality, catalogTime, source);
}

async function readEncoded() {
    const { filePath } = await load();
    return readFile(filePath, "utf8");
}

async function outputs() {
    return (await readdir(cache)).filter((item) => item !== "offset-tmp");
}

async function seed() {
    await prisma.artist.create({
        data: { id: "artist", mbid: "artist", name: "Artist" },
    });
    await prisma.album.create({
        data: {
            id: "album",
            rgMbid: "album",
            title: "Album",
            artistId: "artist",
            primaryType: "Album",
        },
    });
    await prisma.track.create({
        data: {
            id: trackId,
            albumId: "album",
            title: "Song",
            trackNo: 1,
            duration: 10,
            filePath: "source.flac",
            fileModified: catalogTime,
            fileSize: 1,
        },
    });
}

async function playback(qualityName: string) {
    const track = await prisma.track.findUniqueOrThrow({
        where: { id: trackId },
    });
    const app = express();
    app.get("/", (req, res) =>
        serveNativeLibraryTrack({
            req,
            res,
            track,
            requestedQuality: qualityName,
        }),
    );
    return request(app).get("/").set("Range", "bytes=0-2").timeout(5000);
}

function latch() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

function setupHooks() {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db || !process.env.DATABASE_URL)
            throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL);
        await seed();
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    beforeEach(prepareFiles);
    afterEach(async () => {
        await prisma.track.update({
            where: { id: trackId },
            data: { filePath: "source.flac" },
        });
        jest.restoreAllMocks();
        service.destroy();
        await waitForOffsetSweepForTests();
        await rm(root, { force: true, recursive: true });
    });
}

async function prepareFiles() {
    root = await mkdtemp(join(tmpdir(), "soundspan-local-"));
    cache = join(root, "cache");
    source = join(root, "source.flac");
    jest.spyOn(config, "music", "get").mockReturnValue({
        musicPath: root,
        transcodeCachePath: cache,
        transcodeCacheMaxGb: 1,
    });
    service = new AudioStreamingService(root, cache, 1);
    await prisma.transcodedFile.deleteMany({ where: { trackId } });
    await replace("alpha");
    encode.mockReset().mockImplementation(async (input, output) => {
        await writeFile(output, "mp3-" + (await readFile(input, "utf8")));
    });
}

suite("local transcode freshness", () => {
    setupHooks();

    it("rolls back a completed publication when its track vanished before confirmation", async () => {
        const track = await prisma.track.findUniqueOrThrow({
            where: { id: trackId },
        });
        jest.spyOn(prisma.track, "findUnique")
            .mockResolvedValueOnce(track)
            .mockResolvedValueOnce(null);
        await expect(load()).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
        expect(await prisma.transcodedFile.count()).toBe(0);
        expect(await outputs()).toEqual([]);
    });

    it("evicts in stable pages and aggregates more than 2 GiB of output lengths", async () => {
        const ids = Array.from(
            { length: 104 },
            (_, i) => "lru-" + String(i).padStart(3, "0"),
        );
        const bytes = 24 * 1024 * 1024;
        await prisma.track.createMany({
            data: ids.map((id) => ({
                id,
                albumId: "album",
                title: id,
                trackNo: 1,
                duration: 1,
                fileModified: date,
                fileSize: 1,
            })),
        });
        try {
            await prisma.transcodedFile.createMany({
                data: ids.map((id) => ({
                    id,
                    trackId: id,
                    quality,
                    cachePath: id + ".mp3",
                    cacheSize: bytes,
                    sourceModified: date,
                    lastAccessed: date,
                })),
            });
            expect(await service.getCacheSize()).toBe(
                (104 * bytes) / 1024 ** 3,
            );
            const limit = (2 * bytes) / 1024 ** 3;
            await Promise.all([
                service.evictCache(limit),
                service.evictCache(limit),
            ]);
            const kept = await prisma.transcodedFile.findMany({
                orderBy: { id: "asc" },
                select: { id: true },
            });
            expect(kept.map((row) => row.id)).toEqual(ids.slice(-2));
        } finally {
            await prisma.track.deleteMany({ where: { id: { in: ids } } });
        }
    });

    it("will not serve a cache hit left behind by a track rebind", async () => {
        await load();
        await prisma.track.update({
            where: { id: trackId },
            data: { filePath: "elsewhere.flac" },
        });
        await expect(load()).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
        expect(encode).toHaveBeenCalledTimes(1);
    });

    it("maps encoder failure after source removal to the unavailable track response", async () => {
        encode.mockImplementationOnce(async (file) => {
            await unlink(file);
            throw new Error("encoder could not open the file");
        });
        const response = await playback(quality);
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "Track not available" });
        expect(await outputs()).toEqual([]);
    });

    it("protects a rebound track when an old path is still readable", async () => {
        const rebound = join(root, "rebound.flac");
        await writeFile(rebound, "rebound");
        await prisma.track.update({
            where: { id: trackId },
            data: { filePath: "rebound.flac" },
        });
        const current = await service.getStreamFilePath(
            trackId,
            quality,
            catalogTime,
            rebound,
        );
        await expect(load()).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
        expect(await readFile(current.filePath, "utf8")).toBe("mp3-rebound");
        expect(await outputs()).toEqual([basename(current.filePath)]);
        expect(encode).toHaveBeenCalledTimes(1);
    });

    it("will not publish an encode after rebinding the track to a different path", async () => {
        encode.mockImplementationOnce(async (_, output) => {
            await writeFile(output, "unbound");
            await prisma.track.update({
                where: { id: trackId },
                data: { filePath: "other.flac" },
            });
        });
        await expect(load()).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
        expect(await prisma.transcodedFile.count()).toBe(0);
        expect(await outputs()).toEqual([]);
    });

    it("never reuses a retired peer path during refill", async () => {
        const peer = () =>
            service.cacheFederatedStream(
                trackId,
                "original",
                catalogTime,
                "audio/flac",
                async () => ({
                    stream: Readable.from(["media"]),
                    status: 200,
                    mimeType: "audio/flac",
                    contentLength: 5,
                }),
            );
        const old = await peer();
        if ("stream" in old) throw new Error("Expected a complete peer fill");
        await prisma.transcodedFile.deleteMany({ where: { trackId } });
        const fresh = await peer();
        if ("stream" in fresh)
            throw new Error("Expected a replacement peer fill");
        await unlink(old.filePath);
        expect(fresh.filePath).not.toBe(old.filePath);
        expect(await readFile(fresh.filePath, "utf8")).toBe("media");
        expect(await outputs()).toEqual([basename(fresh.filePath)]);
    });

    it("stores a large source signature independently from a small encoded length", async () => {
        const large = 2 ** 31 + 11;
        await truncate(source, large);
        encode.mockImplementation(async (_, output) =>
            writeFile(output, "sample"),
        );
        expect(await readEncoded()).toBe("sample");
        expect(await readEncoded()).toBe("sample");
        expect(encode).toHaveBeenCalledTimes(1);
        expect(await prisma.transcodedFile.findUnique({ where })).toMatchObject(
            { cacheSize: 6 },
        );
    });

    it("reuses a complete output across callers and ignores the scan time", async () => {
        expect(await Promise.all([readEncoded(), readEncoded()])).toEqual([
            "mp3-alpha",
            "mp3-alpha",
        ]);
        expect(await readEncoded()).toBe("mp3-alpha");
        expect(encode).toHaveBeenCalledTimes(1);
        const row = await prisma.transcodedFile.findUniqueOrThrow({ where });
        expect(row.sourceModified).toEqual(date);
        expect(row.cacheSize).toBe(9);
        expect(await outputs()).toEqual([row.cachePath]);
        expect(encode.mock.calls[0][1]).not.toBe(join(cache, row.cachePath));
    });

    it.each([
        ["the size at the same time", "different", date],
        ["the time backward", "older", new Date("2023-03-01T00:00:00Z")],
        ["the time forward", "newer", new Date("2026-03-01T00:00:00Z")],
    ] as const)(
        "regenerates before a scan when changing %s",
        async (_, bytes, time) => {
            expect(await readEncoded()).toBe("mp3-alpha");
            await replace(bytes, time);
            expect(await readEncoded()).toBe("mp3-" + bytes);
            expect(await readEncoded()).toBe("mp3-" + bytes);
            expect(encode).toHaveBeenCalledTimes(2);
            expect(await outputs()).toHaveLength(1);
        },
    );

    it.each(["missing", "short", "long", "symlink"])(
        "repairs a %s cached output",
        async (damage) => {
            const { filePath } = await load();
            if (damage === "short") await truncate(filePath, 3);
            if (damage === "long")
                await writeFile(filePath, "expanded stale file");
            if (damage === "missing" || damage === "symlink")
                await unlink(filePath);
            if (damage === "symlink") {
                const target = join(root, "other");
                await writeFile(target, "wrong-123");
                await symlink(target, filePath);
            }
            expect(await readEncoded()).toBe("mp3-alpha");
            expect(encode).toHaveBeenCalledTimes(2);
            expect(await outputs()).toHaveLength(1);
            if (damage === "symlink")
                expect(await readFile(join(root, "other"), "utf8")).toBe(
                    "wrong-123",
                );
        },
    );

    it("invalidates legacy rows even with a matching timestamp and output size", async () => {
        const name = "a".repeat(32) + ".mp3";
        await writeFile(join(cache, name), "stale");
        await prisma.transcodedFile.create({
            data: {
                trackId,
                quality,
                cachePath: name,
                sourceModified: date,
                cacheSize: 5,
            },
        });
        expect(await readEncoded()).toBe("mp3-alpha");
        expect(await outputs()).toHaveLength(1);
        expect(encode).toHaveBeenCalledTimes(1);
    });

    it("will not read or delete a cache path outside the cache", async () => {
        await prisma.transcodedFile.create({
            data: {
                trackId,
                quality,
                cachePath: "../source.flac",
                sourceModified: new Date(0),
                cacheSize: 5,
            },
        });
        expect(await readEncoded()).toBe("mp3-alpha");
        expect(await readFile(source, "utf8")).toBe("alpha");
    });

    it("keeps a failed partial output out of the cache and permits retry", async () => {
        encode.mockImplementationOnce(async (_, output) => {
            await writeFile(output, "partial");
            throw new Error("encoder failure");
        });
        await expect(load()).rejects.toMatchObject({
            code: "TRANSCODE_FAILED",
        });
        expect(await outputs()).toEqual([]);
        expect(await prisma.transcodedFile.count()).toBe(0);
        expect(await readEncoded()).toBe("mp3-alpha");
    });

    it("rejects an empty encoder output", async () => {
        encode.mockImplementationOnce(async (_, output) =>
            writeFile(output, ""),
        );
        await expect(load()).rejects.toMatchObject({
            code: "TRANSCODE_FAILED",
        });
        expect(await outputs()).toEqual([]);
        expect(await prisma.transcodedFile.count()).toBe(0);
    });

    it("discards a superseded encode without damaging the newer generation", async () => {
        const written = latch();
        const pending = latch();
        encode.mockImplementationOnce(async (_, output) => {
            await writeFile(output, "obsolete");
            written.release();
            await pending.promise;
        });
        const first = load();
        await written.promise;
        expect(await prisma.transcodedFile.count()).toBe(0);
        await replace("replacement");
        const second = readEncoded();
        const results = Promise.allSettled([first, second]);
        pending.release();
        const [old, fresh] = await results;
        expect(old).toMatchObject({
            status: "rejected",
            reason: { code: "TRANSCODE_FAILED" },
        });
        expect(fresh).toEqual({
            status: "fulfilled",
            value: "mp3-replacement",
        });
        expect(await readEncoded()).toBe("mp3-replacement");
        expect(await outputs()).toHaveLength(1);
    });

    it("will not evict a concurrent replacement that reused a row id", async () => {
        const { filePath } = await load();
        const old = await prisma.transcodedFile.findUniqueOrThrow({ where });
        const freshPath = "b".repeat(32) + ".mp3";
        await writeFile(join(cache, freshPath), "new");
        await prisma.transcodedFile.update({
            where,
            data: { cachePath: freshPath, cacheSize: 3 },
        });
        jest.spyOn(service, "getCacheSize").mockResolvedValueOnce(1);
        jest.spyOn(prisma.transcodedFile, "findMany").mockResolvedValueOnce([
            old,
        ]);
        await service.evictCache(0);
        expect(await prisma.transcodedFile.findUnique({ where })).toMatchObject(
            { cachePath: freshPath },
        );
        expect(await readFile(join(cache, freshPath), "utf8")).toBe("new");
        expect(basename(filePath)).toBe(old.cachePath);
    });

    it("preserves original playback and returns ranges from the refreshed MP3", async () => {
        const original = await playback("original");
        expect(original.status).toBe(206);
        expect(original.headers["content-range"]).toBe("bytes 0-2/5");
        expect(encode).not.toHaveBeenCalled();
        await load();
        await replace("replacement");
        const refreshed = await playback(quality);
        expect(refreshed.status).toBe(206);
        expect(refreshed.headers["content-range"]).toBe("bytes 0-2/15");
        expect(encode).toHaveBeenCalledTimes(2);
    });

    it.each(["original", "medium"])(
        "returns unavailable when the %s source disappears",
        async (requested) => {
            await load();
            await unlink(source);
            const response = await playback(requested);
            expect(response.status).toBe(404);
            expect(response.body).toEqual({ error: "Track not available" });
            expect(encode).toHaveBeenCalledTimes(1);
        },
    );
});
