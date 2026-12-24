import { PassThrough } from "node:stream";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { trackMappingService } from "../../services/trackMappingService";

function passthroughAuth(req: Request, _res: Response, next: NextFunction) {
    req.user = {
        id: "user-1",
        username: "tester",
        role: "user",
    };
    next();
}

jest.mock("../../middleware/auth", () => ({
    requireAuth: passthroughAuth,
    requireAuthOrToken: passthroughAuth,
}));

jest.mock("../../middleware/rateLimiter", () => ({
    ytMusicSearchLimiter: (_req: Request, _res: Response, next: NextFunction) =>
        next(),
    ytMusicStreamLimiter: (_req: Request, _res: Response, next: NextFunction) =>
        next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child() {
            return this;
        },
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../../config", () => ({ config: { nodeEnv: "test" } }));

const ytMusicService = {
    isAvailable: jest.fn(),
    getAuthStatus: jest.fn(),
    restoreOAuthWithCredentials: jest.fn(),
    initiateDeviceAuth: jest.fn(),
    pollDeviceAuth: jest.fn(),
    clearAuth: jest.fn(),
    searchCanonical: jest.fn(),
    getAlbum: jest.fn(),
    getArtist: jest.fn(),
    getSong: jest.fn(),
    getStreamInfo: jest.fn(),
    getStreamProxy: jest.fn(),
    getLibrarySongs: jest.fn(),
    getLibraryAlbums: jest.fn(),
    findMatchForTrack: jest.fn(),
    findMatchesForAlbum: jest.fn(),
};

const normalizeYtMusicStreamQuality = jest.fn(
    (quality: string | null | undefined) => {
        const normalized = quality?.trim().toLowerCase();
        return normalized === "low" ||
            normalized === "medium" ||
            normalized === "high" ||
            normalized === "lossless"
            ? normalized
            : undefined;
    },
);

jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService,
    normalizeYtMusicStreamQuality,
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

const prisma = {
    userSettings: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
    },
};
jest.mock("../../utils/db", () => ({
    prisma,
}));

const decrypt = jest.fn((value: string | null) =>
    typeof value === "string" ? value.replace(/^enc:/, "") : null,
);
jest.mock("../../utils/encryption", () => ({
    encrypt: jest.fn((value: string) => `enc:${value}`),
    decrypt: (value: string | null) => decrypt(value),
}));

jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: {
        upsertTrackYtMusic: jest.fn(),
    },
}));

import router from "../youtubeMusic";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/ytmusic", router);

describe("youtubeMusic routes branch coverage", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockGetSystemSettings.mockResolvedValue({
            ytMusicEnabled: true,
            ytMusicClientId: "cid",
            ytMusicClientSecret: "csecret",
        });

        ytMusicService.getAuthStatus.mockResolvedValue({ authenticated: true });
        ytMusicService.searchCanonical.mockResolvedValue({
            query: "q",
            filter: null,
            total: 0,
            results: [],
        });
        ytMusicService.getAlbum.mockResolvedValue({ id: "album" });
        ytMusicService.getSong.mockResolvedValue({ id: "song" });
        ytMusicService.getStreamInfo.mockResolvedValue({
            videoId: "video-00001",
            abr: 160,
            acodec: "opus",
            duration: 100,
            content_type: "audio/webm",
        });
        ytMusicService.getStreamProxy.mockResolvedValue({
            status: 200,
            headers: {
                "content-type": "audio/webm",
                "content-length": "5",
            },
            data: new PassThrough(),
        });
        ytMusicService.getLibrarySongs.mockResolvedValue([{ id: "s1" }]);
        ytMusicService.findMatchForTrack.mockResolvedValue({ videoId: "v1" });

        prisma.userSettings.findUnique.mockResolvedValue({
            userId: "user-1",
            ytMusicOAuthJson: 'enc:{"token":"x"}',
            ytMusicQuality: "LOW",
        });
    });

    it("returns 403 when integration is disabled", async () => {
        mockGetSystemSettings.mockResolvedValueOnce({ ytMusicEnabled: false });

        const res = await request(app)
            .post("/api/ytmusic/search")
            .send({ query: "x" });

        expect(res.status).toBe(403);
        expect(res.body.error).toContain("not enabled");
    });

    it("uses __public__ for album when OAuth credentials are missing", async () => {
        prisma.userSettings.findUnique.mockResolvedValueOnce({
            userId: "user-1",
            ytMusicOAuthJson: null,
        });

        const res = await request(app).get("/api/ytmusic/album/alb-1");

        expect(res.status).toBe(200);
        expect(ytMusicService.getAlbum).toHaveBeenCalledWith(
            "__public__",
            "alb-1",
            expect.any(AbortSignal),
        );
    });

    it("rejects library when user OAuth is missing/expired", async () => {
        prisma.userSettings.findUnique.mockResolvedValueOnce({
            userId: "user-1",
            ytMusicOAuthJson: null,
        });

        const res = await request(app).get("/api/ytmusic/library/songs");

        expect(res.status).toBe(401);
        expect(res.body.error).toContain("authentication expired or missing");
        expect(ytMusicService.getLibrarySongs).not.toHaveBeenCalled();
    });

    it("rejects library when encrypted OAuth cannot be decrypted", async () => {
        prisma.userSettings.findUnique.mockResolvedValueOnce({
            userId: "user-1",
            ytMusicOAuthJson: "enc:broken",
        });
        decrypt.mockReturnValueOnce(null);

        const res = await request(app).get("/api/ytmusic/library/songs");

        expect(res.status).toBe(401);
        expect(res.body.error).toContain("authentication expired or missing");
    });

    it("returns unauthorized when OAuth restore throws", async () => {
        ytMusicService.getAuthStatus.mockResolvedValueOnce({
            authenticated: false,
        });
        prisma.userSettings.findUnique.mockResolvedValueOnce({
            userId: "user-1",
            ytMusicOAuthJson: 'enc:{"refresh_token":"r"}',
        });
        ytMusicService.restoreOAuthWithCredentials.mockRejectedValueOnce(
            new Error("restore failed"),
        );

        const res = await request(app).get("/api/ytmusic/library/albums");

        expect(res.status).toBe(401);
        expect(res.body.error).toContain("authentication expired or missing");
    });

    it("falls back to default stream quality when stored quality is invalid", async () => {
        prisma.userSettings.findUnique.mockResolvedValue({
            userId: "user-1",
            ytMusicOAuthJson: 'enc:{"access_token":"fixture"}',
            ytMusicQuality: "ULTRA",
        });

        const res = await request(app).get(
            "/api/ytmusic/stream-info/video-00001?quality=   ",
        );

        expect(res.status).toBe(200);
        expect(ytMusicService.getStreamInfo).toHaveBeenCalledWith(
            "user-1",
            "video-00001",
            "high",
            expect.any(AbortSignal),
        );
    });

    it("falls back to default stream quality on user settings read failure", async () => {
        prisma.userSettings.findUnique.mockImplementation(
            async ({ select }) => {
                if (select.ytMusicQuality) throw new Error("db unavailable");
                return {
                    userId: "user-1",
                    ytMusicOAuthJson: 'enc:{"access_token":"fixture"}',
                };
            },
        );

        const res = await request(app).get(
            "/api/ytmusic/stream-info/video-00001",
        );

        expect(res.status).toBe(200);
        expect(ytMusicService.getStreamInfo).toHaveBeenCalledWith(
            "user-1",
            "video-00001",
            "high",
            expect.any(AbortSignal),
        );
    });

    it("keeps explicit requested quality string without DB lookup", async () => {
        const res = await request(app).get(
            "/api/ytmusic/stream-info/video-00001?quality=  custom-quality  ",
        );

        expect(res.status).toBe(200);
        expect(prisma.userSettings.findUnique).not.toHaveBeenCalledWith(
            expect.objectContaining({ select: { ytMusicQuality: true } }),
        );
        expect(ytMusicService.getStreamInfo).toHaveBeenCalledWith(
            "user-1",
            "video-00001",
            "custom-quality",
            expect.any(AbortSignal),
        );
    });

    it("validates empty search query and invalid match payloads", async () => {
        const emptySearch = await request(app)
            .post("/api/ytmusic/search")
            .send({ query: "" });
        expect(emptySearch.status).toBe(400);

        const invalidMatch = await request(app)
            .post("/api/ytmusic/match")
            .send({ artist: "Artist", title: "Title", isrc: "123" });
        expect(invalidMatch.status).toBe(400);

        const tooManyTracks = Array.from({ length: 51 }, (_, i) => ({
            artist: `A${i}`,
            title: `T${i}`,
        }));
        const invalidBatch = await request(app)
            .post("/api/ytmusic/match-batch")
            .send({ tracks: tooManyTracks });
        expect(invalidBatch.status).toBe(400);
    });

    it("saves a matched cover under its own artist", async () => {
        ytMusicService.findMatchesForAlbum.mockResolvedValueOnce([
            {
                videoId: "v1",
                title: "Hurt",
                artist: "Johnny Cash",
                duration: 1,
            },
            { videoId: "v2", title: "Closer", duration: 1 },
        ]);

        const res = await request(app)
            .post("/api/ytmusic/match-batch")
            .send({
                tracks: [
                    {
                        artist: "Nine Inch Nails",
                        title: "Hurt",
                        albumTitle: "The Downward Spiral",
                    },
                    {
                        artist: "Nine Inch Nails",
                        title: "Closer",
                        albumTitle: "The Downward Spiral",
                    },
                ],
            });
        await new Promise((resolve) => setImmediate(resolve));

        expect(res.status).toBe(200);
        const saved = (
            trackMappingService.upsertTrackYtMusic as jest.Mock
        ).mock.calls.map(([track]) => [
            track.videoId,
            track.artist,
            track.album,
        ]);
        expect(saved).toEqual([
            ["v1", "Johnny Cash", ""],
            ["v2", "Nine Inch Nails", "The Downward Spiral"],
        ]);
    });

    it("forwards only available stream proxy headers", async () => {
        const stream = new PassThrough();
        ytMusicService.getStreamProxy.mockResolvedValueOnce({
            status: 206,
            headers: {
                "content-type": "audio/webm",
                "content-length": "10",
                "content-range": "bytes 0-9/100",
                "accept-ranges": undefined,
            },
            data: stream,
        });

        const responsePromise = request(app)
            .get("/api/ytmusic/stream/video-00009")
            .set("Range", "bytes=0-9");
        stream.end("0123456789");
        const res = await responsePromise;

        expect(res.status).toBe(206);
        expect(res.headers["content-type"]).toContain("audio/webm");
        expect(res.headers["content-range"]).toBe("bytes 0-9/100");
        expect(res.headers["accept-ranges"]).toBeUndefined();
    });

    it("returns song details for authenticated browse path", async () => {
        const res = await request(app).get("/api/ytmusic/song/video-12345");
        expect(res.status).toBe(200);
        expect(ytMusicService.getSong).toHaveBeenCalledWith(
            "user-1",
            "video-12345",
            expect.any(AbortSignal),
        );
    });

    it("maps public stream-info 451 and generic failures", async () => {
        ytMusicService.getStreamInfo.mockRejectedValueOnce({
            response: { status: 451 },
        });
        const ageRestricted = await request(app).get(
            "/api/ytmusic/stream-info-public/video-00001",
        );
        expect(ageRestricted.status).toBe(451);
        expect(ageRestricted.body.error).toBe("age_restricted");

        ytMusicService.getStreamInfo.mockRejectedValueOnce(new Error("boom"));
        const genericError = await request(app).get(
            "/api/ytmusic/stream-info-public/video-00001",
        );
        expect(genericError.status).toBe(500);
        expect(genericError.body).toEqual({
            error: "Failed to get stream info",
        });
    });

    it("replies with 502 on an early public body error", async () => {
        let earlyOnError: ((err: Error) => void) | undefined;
        const earlyErrorStream = {
            on: (event: string, cb: (err: Error) => void) => {
                if (event === "error") earlyOnError = cb;
                return earlyErrorStream;
            },
            pipe: () => {
                earlyOnError?.(new Error("upstream dropped"));
            },
            destroy: jest.fn(),
            destroyed: false,
        };
        ytMusicService.getStreamProxy.mockResolvedValueOnce({
            status: 200,
            headers: { "content-type": "audio/webm" },
            data: earlyErrorStream,
        });

        const upstreamErrorRes = await request(app).get(
            "/api/ytmusic/stream-public/video-00001",
        );
        expect(upstreamErrorRes.status).toBe(502);

        expect(earlyErrorStream.destroy).toHaveBeenCalled();
    });

    it("terminates a committed public transport on late failure", async () => {
        let onError: ((err: Error) => void) | undefined;
        const syntheticStream = {
            on: (event: string, cb: (err: Error) => void) => {
                if (event === "error") onError = cb;
                return syntheticStream;
            },
            pipe: (res: Response) => {
                res.write("x");
                onError?.(new Error("late upstream error"));
            },
            destroy: jest.fn(),
            destroyed: false,
        };
        ytMusicService.getStreamProxy.mockResolvedValueOnce({
            status: 200,
            headers: { "content-type": "audio/webm" },
            data: syntheticStream,
        });
        await expect(
            request(app).get("/api/ytmusic/stream-public/video-00002"),
        ).rejects.toMatchObject({ code: "ECONNRESET" });
        expect(syntheticStream.destroy).toHaveBeenCalled();
    });

    it("maps public transport errors", async () => {
        ytMusicService.getStreamProxy.mockRejectedValueOnce({
            response: { status: 404 },
        });
        const notFound = await request(app).get(
            "/api/ytmusic/stream-public/video-00005",
        );
        expect(notFound.status).toBe(404);

        ytMusicService.getStreamProxy.mockRejectedValueOnce({
            response: { status: 451 },
        });
        const restricted = await request(app).get(
            "/api/ytmusic/stream-public/video-00004",
        );
        expect(restricted.status).toBe(451);

        ytMusicService.getStreamProxy.mockRejectedValueOnce(
            new Error("proxy failed"),
        );
        const generic = await request(app).get(
            "/api/ytmusic/stream-public/video-00003",
        );
        expect(generic.status).toBe(500);
        expect(generic.body).toEqual({ error: "Failed to stream audio" });
    });

    it("confirms the saved link without rewriting an active sidecar session", async () => {
        ytMusicService.getAuthStatus.mockResolvedValueOnce({
            authenticated: true,
        });

        const res = await request(app).get(
            "/api/ytmusic/library/songs?limit=5",
        );

        expect(res.status).toBe(200);
        expect(ytMusicService.getLibrarySongs).toHaveBeenCalledWith(
            "user-1",
            5,
        );
        expect(
            ytMusicService.restoreOAuthWithCredentials,
        ).not.toHaveBeenCalled();
        expect(prisma.userSettings.findUnique).toHaveBeenCalledWith(
            expect.objectContaining({
                select: { userId: true, ytMusicOAuthJson: true },
            }),
        );
    });
});
