import { Readable } from "node:stream";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockWarn = jest.fn();
const mockRead = jest.fn();
const mockEnabled = jest.fn();

jest.mock("axios", () => ({
    __esModule: true,
    default: { create: () => ({ get: mockGet, post: mockPost }) },
}));
jest.mock("../../config", () => ({
    config: { nodeEnv: "test", ytmusicStreamer: { url: "http://localhost" } },
}));
jest.mock("../../middleware/auth", () => {
    function auth(req: Request, res: Response, next: NextFunction) {
        if (!req.header("x-test-session")) return res.sendStatus(401);
        req.user = { id: "listener", username: "listener", role: "user" };
        next();
    }
    return { requireAuth: auth, requireAuthOrToken: auth };
});
jest.mock("../../middleware/rateLimiter", () => {
    const next = (_req: Request, _res: Response, step: NextFunction) => step();
    return { ytMusicStreamLimiter: next, ytMusicSearchLimiter: next };
});
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: mockEnabled,
}));
jest.mock("../../utils/db", () => ({
    prisma: { userSettings: { findUnique: mockRead, upsert: jest.fn() } },
}));
jest.mock("../../utils/logger", () => {
    const logger = {
        child: () => logger,
        info: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
        warn: mockWarn,
    };
    return { logger };
});
jest.mock("../../utils/encryption", () => ({ decrypt: () => "fixture" }));
jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: {},
}));

import { clearYtUserOAuth } from "../../services/youtubeMusicCredentials";
import router from "../youtubeMusic";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/ytmusic", router);
const videoId = "video-12345";
const playback = {
    videoId,
    abr: 128,
    acodec: "opus",
    duration: 200,
    content_type: "webm",
};
const info = {
    data: { ...playback, url: "private-location", expires_at: 123 },
};
const status = { data: { authenticated: true } };
const path = (route: string) => "/api/ytmusic/" + route + "/" + videoId;
const get = (route: string) =>
    request(app)
        .get(path(route) + "?quality=LoW")
        .set("x-test-session", "yes");

beforeEach(() => {
    jest.resetAllMocks();
    mockEnabled.mockResolvedValue({ ytMusicEnabled: true });
    mockRead.mockResolvedValue({
        userId: "listener",
        ytMusicOAuthJson: "saved",
    });
    mockPost.mockResolvedValue({ data: { status: "ok" } });
});

it.each(["stream-info-public", "stream-public", "album", "artist", "song"])(
    "requires a Soundspan session before opening %s",
    async (route) => {
        const res = await request(app).get(path(route));
        expect(res.status).toBe(401);
        expect(mockEnabled).not.toHaveBeenCalled();
        expect(mockGet).not.toHaveBeenCalled();
    },
);

it.each(["stream-info-public", "stream-public", "album", "artist", "song"])(
    "checks the admin setting before opening %s",
    async (route) => {
        mockEnabled.mockResolvedValueOnce({ ytMusicEnabled: false });
        const res = await get(route);
        expect(res.status).toBe(403);
        expect(mockRead).not.toHaveBeenCalled();
        expect(mockGet).not.toHaveBeenCalled();
    },
);

it.each(["low", "HIGH"])(
    "normalizes %s for the public client without opening a linked session",
    async (quality) => {
        mockGet.mockResolvedValueOnce(info);
        const res = await request(app)
            .get(path("stream-info-public") + "?quality=" + quality)
            .set("x-test-session", "yes");
        expect(res.status).toBe(200);
        expect(res.body).toStrictEqual(playback);
        expect(mockRead).not.toHaveBeenCalled();
        expect(mockGet).toHaveBeenCalledWith(
            "/stream/" + videoId,
            expect.objectContaining({
                params: {
                    user_id: "__public__",
                    quality: quality.toLowerCase(),
                },
                signal: expect.any(AbortSignal),
                maxRedirects: 0,
            }),
        );
    },
);

it("uses the listener on the linked route", async () => {
    mockGet.mockResolvedValueOnce(status).mockResolvedValueOnce(info);
    const result = await get("stream-info");
    expect(result.status).toBe(200);
    expect(result.body).toStrictEqual(playback);
    expect(mockGet).toHaveBeenCalledWith(
        "/stream/" + videoId,
        expect.objectContaining({
            params: { user_id: "listener", quality: "LoW" },
            signal: expect.any(AbortSignal),
        }),
    );
});

it("forwards the requested range under the public identity", async () => {
    mockGet.mockResolvedValueOnce({
        status: 206,
        data: Readable.from([Buffer.from("abc")]),
        headers: {
            "content-type": "application/octet-stream",
            "content-range": "bytes 0-2/4",
            "content-length": "3",
        },
    });
    const result = await get("stream-public").set("Range", "bytes=0-2");
    expect(result.status).toBe(206);
    expect(result.headers["content-range"]).toBe("bytes 0-2/4");
    expect(result.body).toEqual(Buffer.from("abc"));
    expect(mockGet).toHaveBeenCalledWith(
        "/proxy/" + videoId,
        expect.objectContaining({
            headers: { Range: "bytes=0-2" },
            params: { user_id: "__public__", quality: "low" },
            maxRedirects: 0,
        }),
    );
    expect(mockRead).not.toHaveBeenCalled();
});

it("releases a missing public stream without exposing provider bytes", async () => {
    const data = Readable.from(["private-location"]);
    mockGet.mockRejectedValueOnce({ response: { status: 404, data } });
    const result = await get("stream-public");
    expect(result.status).toBe(404);
    expect(result.body).toStrictEqual({ error: "Stream not found" });
    expect(data.destroyed).toBe(true);
});

it("stops the active metadata retry when the linked account disconnects", async () => {
    let cleared: Promise<void> | undefined;
    mockWarn.mockImplementationOnce(() => {
        // Let the retry arm its timer before retiring the account.
        cleared = Promise.resolve().then(() => clearYtUserOAuth("listener"));
    });
    mockGet
        .mockResolvedValueOnce(status)
        .mockRejectedValueOnce({
            response: { status: 503, headers: { "retry-after": "1" } },
        })
        .mockResolvedValueOnce(info);
    const result = await get("stream-info");
    expect(cleared).toBeDefined();
    await cleared;
    expect(result.status).toBe(401);
    expect(mockGet.mock.calls.map(([url]) => url)).toEqual([
        "/auth/status",
        "/stream/" + videoId,
    ]);
    expect(mockPost).toHaveBeenCalledTimes(1);
});

it("round trips an album ID containing encoded punctuation as a single path segment", async () => {
    const browseId = "MPREb=+%?#";
    const data = { browseId, tracks: [], thumbnails: [] };
    mockRead.mockResolvedValueOnce(null);
    mockGet.mockResolvedValueOnce({ data: { ...data, debug: "private" } });
    const url = "/album/" + encodeURIComponent(browseId);
    const res = await request(app)
        .get("/api/ytmusic" + url)
        .set("x-test-session", "yes");
    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual(data);
    expect(mockGet).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
            params: { user_id: "__public__" },
            maxRedirects: 0,
        }),
    );
});

it("rejects another recording before returning catalog fields", async () => {
    const data = {
        videoId: "video-54321",
        duration: 70,
        thumbnails: [],
        title: "private",
    };
    mockGet.mockImplementation(async (url: string) =>
        url === "/auth/status" ? status : { data },
    );
    const res = await get("song");
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ error: "Internal server error" });
    expect(mockGet).toHaveBeenCalledWith(
        "/song/" + videoId,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
});
