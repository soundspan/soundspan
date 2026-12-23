import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";

const mockRoot = mkdtempSync(join(tmpdir(), "soundspan-device-"));
const mockGetStreamFilePath = jest.fn();
const mockFindFirst = jest.fn();
const mockFindMany = jest.fn();

jest.mock("../../config", () => ({
    config: {
        music: {
            musicPath: mockRoot,
            transcodeCachePath: join(mockRoot, "cache"),
            transcodeCacheMaxGb: 1,
        },
    },
}));
jest.mock("../../utils/db", () => ({
    prisma: { track: { findFirst: mockFindFirst, findMany: mockFindMany } },
}));
jest.mock("../audioStreaming", () => ({
    AudioStreamingService: class {
        getStreamFilePath = mockGetStreamFilePath;
        destroy = jest.fn();
    },
}));

import { offlineDeviceRoutes } from "../../routes/offlineDevice";
import { DEVICE_PART_BYTES } from "../deviceTrackFile";

const source = join(mockRoot, "song.flac");
const encoded = join(mockRoot, "encoded.mp3");
const row = { id: "track-1", filePath: "song.flac", fileModified: new Date(0) };
const app = express();
app.use(express.json(), offlineDeviceRoutes);

const prepare = (quality = "high") =>
    request(app).post("/tracks/track-1/prepare").send({ quality });
const part = (index: number | string, version: string, quality = "high") =>
    request(app)
        .get(`/tracks/track-1/parts/${index}`)
        .query({ quality, version })
        .buffer(true)
        .parse((res, done) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => done(null, Buffer.concat(chunks)));
        });
const reconcile = async (version: string) => {
    const tracks = [{ trackId: "track-1", version, quality: "high" }];
    const { body } = await request(app).post("/reconcile").send({ tracks });
    return body.tracks;
};

function missingFile(): Error {
    return Object.assign(new Error("gone"), { code: "ENOENT" });
}

describe("device transfer routes", () => {
    const bytes = Buffer.alloc(DEVICE_PART_BYTES + 3, 7);

    beforeEach(async () => {
        await writeFile(source, "source");
        await writeFile(encoded, bytes);
        mockFindFirst.mockResolvedValue(row);
        mockFindMany.mockResolvedValue([row]);
        mockGetStreamFilePath.mockResolvedValue({
            filePath: encoded,
            mimeType: "audio/mpeg",
        });
    });
    afterAll(() => rm(mockRoot, { recursive: true, force: true }));

    it("describes the encoded file and serves it in verifiable parts", async () => {
        const { body } = await prepare();
        expect(body).toMatchObject({
            trackId: "track-1",
            byteLength: bytes.length,
            mimeType: "audio/mpeg",
            quality: "high",
            partSize: DEVICE_PART_BYTES,
            partCount: 2,
        });
        const parts = [
            await part(0, body.version),
            await part(1, body.version),
        ];
        expect(parts.map((res) => res.status)).toEqual([200, 200]);
        expect(parts[1].headers["cache-control"]).toBe("no-store");
        for (const res of parts) {
            expect(res.headers["x-content-sha256"]).toBe(
                createHash("sha256").update(res.body).digest("hex"),
            );
        }
        const joined = Buffer.concat(parts.map((res) => res.body));
        expect(joined.equals(bytes)).toBe(true);
    });

    it("reports the original quality when no encode was needed", async () => {
        mockGetStreamFilePath.mockResolvedValue({
            filePath: source,
            mimeType: "audio/flac",
        });
        const { body } = await prepare();
        expect(body).toMatchObject({
            quality: "original",
            mimeType: "audio/flac",
        });
    });

    it("rejects a part past the end and an index that is not a number", async () => {
        const { body } = await prepare();
        for (const index of [2, -1, "first"]) {
            expect((await part(index, body.version)).status).toBe(416);
        }
    });

    it("rejects parts of a rebuilt encode but keeps the saved file valid", async () => {
        const { body } = await prepare();
        await utimes(encoded, 1, 1);
        expect((await part(0, body.version)).status).toBe(409);
        expect(await reconcile(body.version)).toEqual([
            { trackId: "track-1", quality: "high", status: "ok" },
        ]);
    });

    it("reports a replaced recording without encoding it", async () => {
        const { body } = await prepare();
        await utimes(source, 1, 1);
        mockGetStreamFilePath.mockClear();
        expect((await part(0, body.version)).status).toBe(409);
        expect((await reconcile(body.version))[0].status).toBe("changed");
        expect(mockGetStreamFilePath).not.toHaveBeenCalled();
    });

    it("asks for a new version when the encode is evicted before the read", async () => {
        const { body } = await prepare();
        await unlink(encoded);
        expect((await part(0, body.version)).status).toBe(409);
    });

    it("answers 404 and removed when the recording has no file", async () => {
        const { body } = await prepare();
        await unlink(source);
        expect((await prepare()).status).toBe(404);
        expect((await part(0, body.version)).status).toBe(404);
        expect((await reconcile(body.version))[0].status).toBe("removed");
    });

    it("never resolves a path outside the music folder", async () => {
        mockFindFirst.mockResolvedValue({ ...row, filePath: "../secret.flac" });
        expect((await prepare()).status).toBe(404);
        expect(mockGetStreamFilePath).not.toHaveBeenCalled();
    });

    it("falls back to the original file without an encoder", async () => {
        mockGetStreamFilePath.mockRejectedValueOnce(
            Object.assign(new Error("no encoder"), {
                code: "FFMPEG_NOT_FOUND",
            }),
        );
        mockGetStreamFilePath.mockResolvedValueOnce({
            filePath: source,
            mimeType: "audio/flac",
        });
        expect((await prepare()).body.quality).toBe("original");
    });

    it("hides unexpected failures behind a static message", async () => {
        mockGetStreamFilePath.mockRejectedValue(new Error("/secret/path"));
        const res = await prepare();
        expect(res.status).toBe(500);
        expect(res.text).not.toContain("secret");
        mockGetStreamFilePath.mockRejectedValue(missingFile());
        expect((await prepare()).status).toBe(404);
    });
});
