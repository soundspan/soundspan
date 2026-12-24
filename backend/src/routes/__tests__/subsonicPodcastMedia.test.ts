import express, { type NextFunction } from "express";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import request from "supertest";

jest.mock("../../middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (
        req: express.Request,
        _res: express.Response,
        next: NextFunction,
    ) => {
        const id = req.get("x-listener") ?? "listener";
        req.user = { id, username: id, role: "user" };
        next();
    },
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: NextFunction,
    ) => next(),
}));
jest.mock("../../workers/queues", () => ({ scanQueue: {} }));
const mockTranscode = jest.fn();
jest.mock("../../services/audioStreaming", () => ({
    AudioStreamingService: mockTranscode,
}));
jest.mock("../../config", () => ({
    config: { music: { musicPath: "/music", transcodeCachePath: "/cache" } },
}));

const mockEpisode = jest.fn();
const mockShow = jest.fn();
const mockTrack = jest.fn();
jest.mock("../../utils/db", () => ({
    prisma: {
        podcast: { findFirst: mockShow },
        podcastEpisode: { findFirst: mockEpisode, update: jest.fn() },
        track: { findFirst: mockTrack },
    },
}));

const mockCachedPath = jest.fn();
const mockCacheInBackground = jest.fn();
jest.mock("../../services/podcastDownload", () => ({
    getCachedFilePath: mockCachedPath,
    isDownloading: () => false,
    downloadInBackground: mockCacheInBackground,
}));

let mockCoverRoot = "";
jest.mock("../../services/podcastCache", () => ({
    podcastCacheService: { getCoverCacheRoot: () => mockCoverRoot },
}));

const mockGet = jest.fn();
jest.mock("axios", () => ({
    __esModule: true,
    default: { get: mockGet, head: jest.fn(), isCancel: () => false },
}));
jest.mock("dns/promises", () => ({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));
const mockFetchImage = jest.fn();
jest.mock("../../services/imageProxy", () => ({
    fetchExternalImage: mockFetchImage,
}));

import router from "../subsonic";

const app = express();
app.use("/rest", router);

const episode = {
    id: "ep",
    title: 'Part 1: "Start"\r\nX-Injected: yes',
    audioUrl: "https://media.example/ep.mp3",
    fileSize: 10,
    mimeType: "audio/mpeg",
};
let directory = "";
let cachedFile = "";

/** Answer like the database: only the subscriber finds the row. */
function onlyFor(row: unknown) {
    return async ({
        where,
    }: {
        where: {
            podcast?: { subscriptions: { some: { userId: string } } };
            subscriptions?: { some: { userId: string } };
        };
    }) => {
        const scope = where.podcast?.subscriptions ?? where.subscriptions;
        return scope?.some.userId === "listener" ? row : null;
    };
}

function remote(body: string, status = 200, headers = {}) {
    return {
        status,
        data: Readable.from([Buffer.from(body)]),
        headers: { "content-length": String(body.length), ...headers },
    };
}

function call(path: string, id: string, listener = "listener") {
    return request(app)
        .get(`/rest/${path}`)
        .set("x-listener", listener)
        .query({ f: "json", id })
        .buffer(true);
}

beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "subsonic-podcast-"));
    mockCoverRoot = join(directory, "covers");
    await mkdir(mockCoverRoot);
    cachedFile = join(directory, "ep.mp3");
    await writeFile(cachedFile, "0123456789");
    await writeFile(join(directory, "outside.jpg"), "outside");
});
afterAll(() => rm(directory, { recursive: true, force: true }));
beforeEach(() => {
    mockEpisode.mockReset().mockImplementation(onlyFor(episode));
    mockShow.mockReset().mockResolvedValue(null);
    mockCachedPath.mockReset().mockResolvedValue(cachedFile);
    mockCacheInBackground.mockReset().mockReturnValue(true);
    mockGet.mockReset();
    mockFetchImage.mockReset();
    mockTrack.mockReset().mockResolvedValue(null);
});

describe.each(["stream", "download"])("%s an episode", (path) => {
    it("sends the cached file without transcoding", async () => {
        const response = await call(path, "pe-ep").query({
            maxBitRate: "128",
            format: "opus",
            timeOffset: "30",
        });
        expect(response.status).toBe(200);
        expect(response.headers).toMatchObject({
            "content-type": "audio/mpeg",
            "content-length": "10",
            "accept-ranges": "bytes",
            "cache-control": "private, no-store",
        });
        expect(response.body.toString()).toBe("0123456789");
        expect(mockTranscode).not.toHaveBeenCalled();
        expect(mockGet).not.toHaveBeenCalled();
    });

    it("sends a range of the cached file", async () => {
        const response = await call(path, "pe-ep").set("Range", "bytes=2-4");
        expect(response.status).toBe(206);
        expect(response.headers["content-range"]).toBe("bytes 2-4/10");
        expect(response.body.toString()).toBe("234");
    });

    it("answers 416 beyond the cached file", async () => {
        const response = await call(path, "pe-ep").set("Range", "bytes=10-");
        expect(response.status).toBe(416);
        expect(response.headers["content-range"]).toBe("bytes */10");
        expect(response.headers).not.toHaveProperty("content-disposition");
        expect(mockGet).not.toHaveBeenCalled();
    });

    it("streams an uncached episode and caches it in the background", async () => {
        mockCachedPath.mockResolvedValue(null);
        mockGet.mockResolvedValue(
            remote("234", 206, { "content-range": "bytes 2-4/10" }),
        );
        const response = await call(path, "pe-ep").set("Range", "bytes=2-4");
        expect(response.status).toBe(206);
        expect(response.headers["content-range"]).toBe("bytes 2-4/10");
        expect(response.body.toString()).toBe("234");
        expect(mockCacheInBackground).toHaveBeenCalledWith(
            "ep",
            episode.audioUrl,
            "listener",
        );
    });

    it("relays 416 from the feed host", async () => {
        mockCachedPath.mockResolvedValue(null);
        mockGet.mockRejectedValue({
            response: {
                status: 416,
                headers: { "content-range": "bytes */8" },
            },
        });
        const response = await call(path, "pe-ep").set("Range", "bytes=10-");
        expect(response.status).toBe(416);
        expect(response.headers["content-range"]).toBe("bytes */8");
    });

    it.each([
        ["another listener", "pe-ep", "stranger"],
        ["an empty episode ID", "pe-", "listener"],
    ])("answers not found for %s", async (_label, id, listener) => {
        const response = await call(path, id, listener);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)["subsonic-response"].error).toEqual({
            code: 70,
            message: "Episode not found",
        });
        expect(response.headers).not.toHaveProperty("content-disposition");
        expect(mockCachedPath).not.toHaveBeenCalled();
    });

    it.each([
        ["https://media.example/ep.mp3", "Failed to stream episode"],
        ["http://127.0.0.1/ep.mp3", "Upstream audio source not allowed"],
    ])("reports a failure of %s as a protocol error", async (url, message) => {
        mockEpisode.mockResolvedValue({ ...episode, audioUrl: url });
        mockCachedPath.mockResolvedValue(null);
        mockGet.mockRejectedValue(new Error("secret host detail"));
        const response = await call(path, "pe-ep");
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)["subsonic-response"].error).toEqual({
            code: 0,
            message,
        });
        expect(response.headers).not.toHaveProperty("content-disposition");
    });

    it("reads an unprefixed ID as a track", async () => {
        const response = await call(path, "ep");
        expect(JSON.parse(response.text)["subsonic-response"].error).toEqual({
            code: 70,
            message: "Song not found",
        });
        expect(mockTrack.mock.calls[0][0].where.id).toBe("ep");
        expect(mockEpisode).not.toHaveBeenCalled();
    });
});

it("names only downloads, without header injection", async () => {
    const streamed = await call("stream", "pe-ep");
    expect(streamed.headers).not.toHaveProperty("content-disposition");
    const saved = await call("download", "pe-ep");
    expect(saved.headers).not.toHaveProperty("x-injected");
    expect(saved.headers["content-disposition"]).toBe(
        "attachment; filename=\"Part 1_ _Start_ X-Injected_ yes.mp3\"; filename*=UTF-8''Part%201_%20_Start_%20X-Injected_%20yes.mp3",
    );
});

describe("getCoverArt for podcasts", () => {
    const noArt = { imageUrl: null, localCoverPath: null };
    const remoteArt = (name: string) => ({
        imageUrl: `https://img.example/${name}`,
        localCoverPath: null,
    });
    let png: Buffer;

    beforeAll(async () => {
        png = await sharp({
            create: { width: 300, height: 300, channels: 3, background: "red" },
        })
            .png()
            .toBuffer();
        await writeFile(join(mockCoverRoot, "podcast_show.jpg"), "local-show");
    });
    beforeEach(() => {
        mockFetchImage.mockResolvedValue({
            ok: true,
            buffer: png,
            contentType: "image/png",
        });
    });

    it("prefers the cached show cover", async () => {
        mockShow.mockImplementation(
            onlyFor({
                ...remoteArt("show"),
                localCoverPath: join(mockCoverRoot, "podcast_show.jpg"),
            }),
        );
        const response = await call("getCoverArt", "pc-show");
        expect(response.body.toString()).toBe("local-show");
        expect(response.headers["cache-control"]).toBe(
            "private, max-age=86400",
        );
        expect(mockFetchImage).not.toHaveBeenCalled();
    });

    it("resizes remote episode art", async () => {
        mockEpisode.mockResolvedValue({
            ...remoteArt("episode"),
            podcast: remoteArt("show"),
        });
        const response = await call("getCoverArt", "pe-ep").query({ size: 64 });
        expect(mockFetchImage.mock.calls[0][0].url).toBe(
            "https://img.example/episode",
        );
        expect((await sharp(response.body).metadata()).width).toBe(64);
    });

    it("never reads outside the cover directory", async () => {
        mockShow.mockResolvedValue({
            ...remoteArt("show"),
            localCoverPath: join(directory, "outside.jpg"),
        });
        const response = await call("getCoverArt", "pc-show");
        expect(response.headers["content-type"]).toBe("image/png");
    });

    it("falls back to the show when the episode has no art", async () => {
        mockEpisode.mockResolvedValue({
            ...noArt,
            podcast: remoteArt("show"),
        });
        const response = await call("getCoverArt", "pe-ep");
        expect(response.status).toBe(200);
        expect(mockFetchImage.mock.calls[0][0].url).toBe(
            "https://img.example/show",
        );
    });

    it("falls back to the show when the episode art fails to load", async () => {
        mockEpisode.mockResolvedValue({
            ...remoteArt("gone"),
            podcast: remoteArt("show"),
        });
        mockFetchImage.mockResolvedValueOnce({
            ok: false,
            status: "not_found",
        });
        const response = await call("getCoverArt", "pe-ep");
        expect(response.headers["content-type"]).toBe("image/png");
    });

    it.each(["text/html", "image/svg+xml; charset=utf-8"])(
        "refuses active content served as %s",
        async (contentType) => {
            mockShow.mockResolvedValue(remoteArt("show"));
            mockFetchImage.mockResolvedValue({
                ok: true,
                buffer: Buffer.from("<script/>"),
                contentType,
            });
            const response = await call("getCoverArt", "pc-show");
            expect(
                JSON.parse(response.text)["subsonic-response"].error,
            ).toEqual({ code: 70, message: "Cover art not found" });
        },
    );

    it.each(["pc-show", "pe-ep"])(
        "hides %s from a listener without the subscription",
        async (id) => {
            mockShow.mockImplementation(onlyFor(remoteArt("show")));
            mockEpisode.mockImplementation(
                onlyFor({ ...noArt, podcast: remoteArt("show") }),
            );
            const response = await call("getCoverArt", id, "stranger");
            expect(
                JSON.parse(response.text)["subsonic-response"].error,
            ).toEqual({ code: 70, message: "Cover art not found" });
            expect(mockFetchImage).not.toHaveBeenCalled();
        },
    );
});
