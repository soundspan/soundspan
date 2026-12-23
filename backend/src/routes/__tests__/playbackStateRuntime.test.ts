import express from "express";
import request from "supertest";

jest.mock("../../middleware/rateLimitStore", () => {
    const { MemoryStore } = jest.requireActual("express-rate-limit");
    return {
        createRedisRateLimitOptions: () => ({
            store: new MemoryStore(),
            passOnStoreError: true,
        }),
    };
});

jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: any, _res: any, next: () => void) => {
        req.user ??= { id: "u1" };
        next();
    },
}));

const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();
jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: (...args: unknown[]) => mockLoggerWarn(...args),
        error: (...args: unknown[]) => mockLoggerError(...args),
    },
}));

const prisma = {
    playbackState: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
        createMany: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn(),
    },
    track: { findMany: jest.fn() },
};

const Prisma = {
    DbNull: { __dbNull: true },
};

jest.mock("../../utils/db", () => ({
    prisma,
    Prisma,
}));

const mockLoadAccess = jest.fn();
jest.mock("../../services/remoteLibrary/providers", () => ({
    loadRemoteLibraryAccess: (userId: string) => mockLoadAccess(userId),
}));

const mockLoadPlayablePeerIds = jest.fn(async () => new Set<string>());
jest.mock("../../services/playbackAvailability", () => ({
    loadPlayablePeerIds: () => mockLoadPlayablePeerIds(),
}));

import router from "../playbackState";
import { resolveLastPlayedAt } from "../playbackStateRequest";
import { requireAuth } from "../../middleware/auth";
import { playbackStateLimiter } from "../../middleware/rateLimiter";
import { prisma as prismaClient, Prisma as PrismaClient } from "../../utils/db";

const mockFindUnique = prismaClient.playbackState.findUnique as jest.Mock;
const mockUpsert = prismaClient.playbackState.upsert as jest.Mock;
const mockCreateMany = prismaClient.playbackState.createMany as jest.Mock;
const mockDeleteMany = prismaClient.playbackState.deleteMany as jest.Mock;
const mockFindSnapshots = prismaClient.playbackState.findMany as jest.Mock;
const mockFindTracks = prismaClient.track.findMany as jest.Mock;

function getHandler(method: "get" | "post" | "delete", path: string) {
    const handlers = getRouteHandlers(method, path);
    return handlers[handlers.length - 1];
}

function getRouteHandlers(method: "get" | "post" | "delete", path: string) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );

    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    }

    return layer.route.stack.map((entry: any) => entry.handle);
}

function createRuntimeApp() {
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.use("/", router);
    return app;
}

function createRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            return res;
        }),
    };

    return res;
}

function createForeignKeyError(constraint?: string): Error {
    return Object.assign(new Error("foreign key constraint failed"), {
        code: "P2003",
        ...(constraint ? { meta: { constraint } } : {}),
    });
}

describe("playbackState routes runtime", () => {
    const getState = getHandler("get", "/");
    const postState = getHandler("post", "/");
    const deleteState = getHandler("delete", "/");

    beforeEach(() => {
        jest.clearAllMocks();
        mockFindUnique.mockReset();
        mockUpsert.mockReset();
        mockDeleteMany.mockReset();
        mockCreateMany.mockReset();
    });

    it("attaches the playback-state limiter before auth on every route", () => {
        for (const method of ["get", "post", "delete"] as const) {
            const handlers = getRouteHandlers(method, "/");
            expect(handlers).toHaveLength(3);
            expect(handlers[0]).toBe(playbackStateLimiter);
            expect(handlers[1]).toBe(requireAuth);
        }
    });

    it("allows the normal four playback-state updates per minute", async () => {
        mockUpsert.mockResolvedValue({ id: "state-normal-cadence" });
        const app = createRuntimeApp();
        const statuses: number[] = [];

        for (let update = 0; update < 4; update += 1) {
            const response = await request(app)
                .post("/")
                .set("X-Forwarded-For", "198.51.100.10")
                .send({
                    playbackType: "track",
                    trackId: "track-1",
                    currentTime: update * 15,
                });
            statuses.push(response.status);
        }

        expect(statuses).toEqual([200, 200, 200, 200]);
        expect(mockUpsert).toHaveBeenCalledTimes(4);
    });

    it("returns 429 at the finite playback-state request boundary", async () => {
        mockFindUnique.mockResolvedValue({ id: "state-rate-boundary" });
        const app = createRuntimeApp();

        for (let requestCount = 1; requestCount <= 600; requestCount += 1) {
            const response = await request(app)
                .get("/")
                .set("X-Forwarded-For", "198.51.100.11");
            expect(response.status).toBe(200);
        }

        const limitedResponse = await request(app)
            .get("/")
            .set("X-Forwarded-For", "198.51.100.11");

        expect(limitedResponse.status).toBe(429);
        expect(mockFindUnique).toHaveBeenCalledTimes(600);
    }, 30_000);

    it("gets state for a device-specific record", async () => {
        mockFindUnique.mockResolvedValueOnce({
            id: "state-1",
            userId: "u1",
            deviceId: "device-A",
            playbackType: "track",
        });

        const req = {
            user: { id: "u1" },
            header: (name: string) =>
                name === "X-Playback-Device-Id" ? "  device-A  " : undefined,
        } as any;
        const res = createRes();

        await getState(req, res);

        expect(mockFindUnique).toHaveBeenCalledWith({
            where: { userId_deviceId: { userId: "u1", deviceId: "device-A" } },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "state-1",
                playbackType: "track",
            }),
        );
    });

    it("falls back to legacy state and migrates it for non-legacy devices", async () => {
        const legacyState = {
            id: "legacy-state",
            userId: "u1",
            deviceId: "legacy",
            playbackType: "podcast",
            trackId: null,
            audiobookId: null,
            podcastId: "pod-1",
            queue: null,
            currentIndex: 1,
            isShuffle: false,
            isPlaying: false,
            currentTime: 45,
        };

        mockFindUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(legacyState);
        mockCreateMany.mockResolvedValueOnce({ count: 1 });

        const req = {
            user: { id: "u1" },
            header: () => "mobile",
        } as any;
        const res = createRes();

        await getState(req, res);

        expect(mockFindUnique).toHaveBeenNthCalledWith(1, {
            where: { userId_deviceId: { userId: "u1", deviceId: "mobile" } },
        });
        expect(mockFindUnique).toHaveBeenNthCalledWith(2, {
            where: { userId_deviceId: { userId: "u1", deviceId: "legacy" } },
        });
        expect(mockCreateMany).toHaveBeenCalledWith({
            data: expect.objectContaining({
                userId: "u1",
                deviceId: "mobile",
                playbackType: "podcast",
                queue: (PrismaClient as any).DbNull,
                currentIndex: 1,
                isPlaying: false,
                currentTime: 45,
            }),
            skipDuplicates: true,
        });
        expect(mockUpsert).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe(legacyState);
    });

    it("retries legacy migration once without a concurrently deleted audiobook", async () => {
        const legacyState = {
            userId: "u1",
            deviceId: "legacy",
            playbackType: "audiobook",
            trackId: null,
            audiobookId: "deleted-book",
            podcastId: null,
            queue: null,
            currentIndex: 1,
            isShuffle: false,
            isPlaying: true,
            currentTime: 45,
        };
        mockFindUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(legacyState);
        mockCreateMany
            .mockRejectedValueOnce(
                createForeignKeyError("PlaybackState_audiobookId_fkey"),
            )
            .mockResolvedValueOnce({ count: 1 });

        const res = createRes();
        await getState(
            { user: { id: "u1" }, header: () => "mobile" } as any,
            res,
        );

        expect(mockCreateMany).toHaveBeenCalledTimes(2);
        expect(mockCreateMany).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                data: expect.objectContaining({ audiobookId: null }),
            }),
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe(legacyState);
    });

    it("returns a personal save that lands before the legacy copy", async () => {
        const personal = { deviceId: "mobile", trackId: "personal" };
        mockFindUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ userId: "u1", deviceId: "legacy" })
            .mockResolvedValueOnce(personal);
        mockCreateMany.mockResolvedValueOnce({ count: 0 });
        const res = createRes();

        await getState(
            { user: { id: "u1" }, header: () => "mobile" } as any,
            res,
        );

        expect(mockUpsert).not.toHaveBeenCalled();
        expect(res.body).toBe(personal);
    });

    it("returns null when neither device nor legacy state exists", async () => {
        mockFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

        const req = {
            user: { id: "u1" },
            header: () => "",
        } as any;
        const res = createRes();

        await getState(req, res);

        expect(mockFindUnique).toHaveBeenCalledTimes(2);
        expect(mockUpsert).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body).toBeNull();
    });

    it("returns 500 when get state fails", async () => {
        mockFindUnique.mockRejectedValueOnce(new Error("db down"));

        const req = {
            user: { id: "u1" },
            header: () => "device-1",
        } as any;
        const res = createRes();

        await getState(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get playback state" });
    });

    it("validates playbackType and rejects invalid values", async () => {
        const missingReq = {
            user: { id: "u1" },
            header: () => "d1",
            body: {},
        } as any;
        const missingRes = createRes();
        await postState(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(400);
        expect(missingRes.body).toEqual({ error: "playbackType is required" });

        const invalidReq = {
            user: { id: "u1" },
            header: () => "d1",
            body: { playbackType: "video" },
        } as any;
        const invalidRes = createRes();
        await postState(invalidReq, invalidRes);
        expect(invalidRes.statusCode).toBe(400);
        expect(invalidRes.body).toEqual({ error: "Invalid playbackType" });
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "[PlaybackState] Invalid playbackType: video",
        );
    });

    it("sanitizes queue payload and upserts bounded values", async () => {
        mockUpsert.mockResolvedValueOnce({
            id: "state-2",
            userId: "u1",
            deviceId: "legacy",
            playbackType: "track",
        });

        const req = {
            user: { id: "u1" },
            header: () => "   ",
            body: {
                playbackType: "track",
                trackId: "track-1",
                queue: [
                    {
                        id: "t1",
                        title: "First Track",
                        duration: "215",
                        streamSource: "youtube",
                        youtubeVideoId: "yt-123",
                        artist: { id: "a1", name: "Artist A" },
                        album: {
                            id: "al1",
                            title: "Album A",
                            coverArt: "/img/a.jpg",
                        },
                    },
                    null,
                    { title: "missing id" },
                    {
                        id: "t2",
                        title: "Second Track",
                        duration: 180,
                        artist: null,
                        album: null,
                    },
                ],
                currentIndex: 999,
                currentTime: -25,
                isShuffle: true,
                isPlaying: true,
            },
        } as any;
        const res = createRes();

        await postState(req, res);

        expect(mockUpsert).toHaveBeenCalledWith({
            where: { userId_deviceId: { userId: "u1", deviceId: "legacy" } },
            update: expect.objectContaining({
                playbackType: "track",
                trackId: "track-1",
                queue: [
                    expect.objectContaining({
                        id: "t1",
                        duration: 215,
                        mediaSource: "youtube",
                        streamSource: "youtube",
                        youtubeVideoId: "yt-123",
                        provider: expect.objectContaining({
                            source: "youtube",
                            providerTrackId: "yt-123",
                        }),
                    }),
                    expect.objectContaining({ id: "t2", duration: 180 }),
                ],
                currentIndex: 1,
                currentTime: 0,
                isShuffle: true,
                isPlaying: true,
            }),
            create: expect.objectContaining({
                userId: "u1",
                deviceId: "legacy",
                isPlaying: true,
                queue: [
                    expect.objectContaining({
                        id: "t1",
                        mediaSource: "youtube",
                        provider: expect.objectContaining({
                            source: "youtube",
                            providerTrackId: "yt-123",
                        }),
                    }),
                    expect.objectContaining({ id: "t2" }),
                ],
            }),
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "state-2",
                playbackType: "track",
            }),
        );
    });

    it("round-trips youtube-direct queue items with their audio format", async () => {
        mockUpsert.mockResolvedValueOnce({
            id: "state-yt-direct",
            userId: "u1",
            deviceId: "desktop",
            playbackType: "track",
        });

        const req = {
            user: { id: "u1" },
            header: () => "desktop",
            body: {
                playbackType: "track",
                trackId: "yt-dQw4w9WgXcQ",
                queue: [
                    {
                        id: "yt-dQw4w9WgXcQ",
                        title: "Some DJ Set",
                        duration: 7200,
                        streamSource: "youtube-direct",
                        youtubeVideoId: "dQw4w9WgXcQ",
                        youtubeAudioFormat: "webm",
                        artist: { name: "Uploader" },
                        album: { title: "YouTube" },
                    },
                ],
                currentIndex: 0,
            },
        } as any;
        const res = createRes();

        await postState(req, res);

        expect(mockUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({
                    queue: [
                        expect.objectContaining({
                            id: "yt-dQw4w9WgXcQ",
                            mediaSource: "youtube-direct",
                            streamSource: "youtube-direct",
                            youtubeVideoId: "dQw4w9WgXcQ",
                            youtubeAudioFormat: "webm",
                            provider: expect.objectContaining({
                                source: "youtube-direct",
                                providerTrackId: "dQw4w9WgXcQ",
                                youtubeVideoId: "dQw4w9WgXcQ",
                                youtubeAudioFormat: "webm",
                            }),
                        }),
                    ],
                }),
            }),
        );
        expect(res.statusCode).toBe(200);
    });

    it("passes through podcast episode queue items and defaults tracks to itemType track", async () => {
        mockUpsert.mockResolvedValueOnce({
            id: "state-mixed",
            userId: "u1",
            deviceId: "legacy",
            playbackType: "podcast",
        });

        const req = {
            user: { id: "u1" },
            header: () => "",
            body: {
                playbackType: "podcast",
                podcastId: "pod-1:ep-1",
                queue: [
                    {
                        itemType: "episode",
                        id: "pod-1:ep-1",
                        title: "Episode One",
                        podcastTitle: "My Podcast",
                        podcastId: "pod-1",
                        episodeId: "ep-1",
                        coverUrl: "/covers/pod.jpg",
                        duration: "3600",
                        description: "should be stripped",
                    },
                    {
                        // Derives podcastId/episodeId from the composite id.
                        itemType: "episode",
                        id: "pod-2:ep-9",
                        title: "Episode Nine",
                        duration: 120,
                    },
                    {
                        id: "t1",
                        title: "Queued Track",
                        duration: 200,
                        artist: { id: "a1", name: "Artist A" },
                        album: { id: "al1", title: "Album A", coverArt: null },
                    },
                ],
                currentIndex: 0,
            },
        } as any;
        const res = createRes();

        await postState(req, res);

        const savedQueue = mockUpsert.mock.calls[0][0].update.queue;
        expect(savedQueue).toHaveLength(3);
        expect(savedQueue[0]).toEqual({
            itemType: "episode",
            id: "pod-1:ep-1",
            title: "Episode One",
            podcastTitle: "My Podcast",
            podcastId: "pod-1",
            episodeId: "ep-1",
            coverUrl: "/covers/pod.jpg",
            duration: 3600,
        });
        expect(savedQueue[1]).toEqual(
            expect.objectContaining({
                itemType: "episode",
                podcastId: "pod-2",
                episodeId: "ep-9",
                coverUrl: null,
            }),
        );
        expect(savedQueue[2]).toEqual(
            expect.objectContaining({
                itemType: "track",
                id: "t1",
                title: "Queued Track",
            }),
        );
        expect(res.statusCode).toBe(200);
    });

    it("falls back to DbNull when queue sanitization throws", async () => {
        mockUpsert.mockResolvedValueOnce({ id: "state-3" });

        const badItem: any = {};
        Object.defineProperty(badItem, "id", {
            get() {
                throw new Error("bad getter");
            },
        });

        const req = {
            user: { id: "u1" },
            header: () =>
                "device-id-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
            body: {
                playbackType: "podcast",
                podcastId: "pod-9",
                queue: [badItem],
            },
        } as any;
        const res = createRes();

        await postState(req, res);

        const whereArg = mockUpsert.mock.calls[0][0].where;
        expect(whereArg.userId_deviceId.deviceId).toHaveLength(128);
        expect(mockUpsert.mock.calls[0][0].update.queue).toBe(
            (PrismaClient as any).DbNull,
        );
        expect(res.statusCode).toBe(200);
    });

    it("does not overwrite persisted play intent when isPlaying is omitted", async () => {
        mockUpsert.mockResolvedValueOnce({ id: "state-4" });

        const req = {
            user: { id: "u1" },
            header: () => "desktop",
            body: {
                playbackType: "track",
                trackId: "track-77",
            },
        } as any;
        const res = createRes();

        await postState(req, res);

        expect(mockUpsert.mock.calls[0][0].update).toEqual(
            expect.not.objectContaining({ isPlaying: expect.anything() }),
        );
        expect(mockUpsert.mock.calls[0][0].update).toEqual(
            expect.not.objectContaining({
                queue: expect.anything(),
                currentIndex: expect.anything(),
                isShuffle: expect.anything(),
                currentTime: expect.anything(),
            }),
        );
        expect(mockUpsert.mock.calls[0][0].create.isPlaying).toBe(false);
        expect(mockUpsert.mock.calls[0][0].create.currentTime).toBe(0);
        expect(mockUpsert.mock.calls[0][0].create.currentIndex).toBe(0);
        expect(mockUpsert.mock.calls[0][0].create.queue).toBe(
            (PrismaClient as any).DbNull,
        );
        expect(res.statusCode).toBe(200);
    });

    it("returns a sanitized 500 when save fails", async () => {
        mockUpsert.mockRejectedValueOnce(new Error("write failed"));

        const req = {
            user: { id: "u1" },
            header: () => "dev",
            body: { playbackType: "track", trackId: "t1" },
        } as any;
        const res = createRes();

        await postState(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to save playback state" });
        expect(JSON.stringify(res.body)).not.toContain("write failed");
    });

    it("retries a save once with null audiobook payloads after its FK fails", async () => {
        mockUpsert
            .mockRejectedValueOnce(
                createForeignKeyError("PlaybackState_audiobookId_fkey"),
            )
            .mockResolvedValueOnce({
                id: "state-without-deleted-book",
                audiobookId: null,
            });
        const req = {
            user: { id: "u1" },
            header: () => "desktop",
            body: {
                playbackType: "audiobook",
                audiobookId: "deleted-book",
                currentTime: 25,
            },
        } as any;
        const res = createRes();

        await postState(req, res);

        expect(mockUpsert).toHaveBeenCalledTimes(2);
        expect(mockUpsert).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                update: expect.objectContaining({
                    playbackType: "audiobook",
                    audiobookId: null,
                    currentTime: 25,
                }),
                create: expect.objectContaining({
                    playbackType: "audiobook",
                    audiobookId: null,
                    currentTime: 25,
                }),
            }),
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            id: "state-without-deleted-book",
            audiobookId: null,
        });
    });

    it("does not retry an audiobook FK violation more than once", async () => {
        mockUpsert
            .mockRejectedValueOnce(
                createForeignKeyError("PlaybackState_audiobookId_fkey"),
            )
            .mockRejectedValueOnce(
                createForeignKeyError("PlaybackState_audiobookId_fkey"),
            );
        const res = createRes();

        await postState(
            {
                user: { id: "u1" },
                header: () => "desktop",
                body: {
                    playbackType: "audiobook",
                    audiobookId: "deleted-book",
                },
            } as any,
            res,
        );

        expect(mockUpsert).toHaveBeenCalledTimes(2);
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to save playback state" });
    });

    it("does not retry a P2003 for a different playback-state constraint", async () => {
        mockUpsert.mockRejectedValueOnce(
            createForeignKeyError("PlaybackState_userId_fkey"),
        );
        const res = createRes();

        await postState(
            {
                user: { id: "u1" },
                header: () => "desktop",
                body: { playbackType: "track", trackId: "track-1" },
            } as any,
            res,
        );

        expect(mockUpsert).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to save playback state" });
    });

    it("does not retry a nameless P2003", async () => {
        mockUpsert.mockRejectedValueOnce(createForeignKeyError());
        const res = createRes();

        await postState(
            {
                user: { id: "u1" },
                header: () => "desktop",
                body: {
                    playbackType: "audiobook",
                    audiobookId: "deleted-book",
                },
            } as any,
            res,
        );

        expect(mockUpsert).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to save playback state" });
    });

    it("deletes state for the current device and handles failures", async () => {
        mockDeleteMany.mockResolvedValueOnce({ count: 1 });
        const req = {
            user: { id: "u1" },
            header: () => "mobile",
        } as any;
        const res = createRes();

        await deleteState(req, res);

        expect(mockDeleteMany).toHaveBeenCalledWith({
            where: { userId: "u1", deviceId: { in: ["mobile", "legacy"] } },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true });

        mockDeleteMany.mockRejectedValueOnce(new Error("delete failed"));
        const errorRes = createRes();
        await deleteState(req, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to delete playback state",
        });
    });
});

describe("saving a queue for another device", () => {
    const save = (body: Record<string, unknown>) =>
        request(createRuntimeApp())
            .post("/")
            .set("X-Playback-Device-Id", "desktop")
            .send({ playbackType: "track", trackId: "a", ...body });
    const written = () => mockUpsert.mock.calls[0][0];

    beforeEach(() => {
        jest.clearAllMocks();
        mockFindUnique.mockReset();
        mockUpsert.mockReset().mockResolvedValue({});
    });

    const now = new Date("2026-05-02T12:00:00.000Z");
    const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);

    it.each([
        ["a playing tab", { isPlaying: true, lastHeardAgoSeconds: 0 }, now],
        ["a pause", { isPlaying: false, lastHeardAgoSeconds: 1 }, ago(1)],
        [
            "a page closed hours after its pause",
            { isPlaying: false, lastHeardAgoSeconds: 10_800 },
            ago(10_800),
        ],
        [
            "the oldest accepted age",
            { isPlaying: false, lastHeardAgoSeconds: 604_800 },
            ago(604_800),
        ],
        ["a client without the age that plays", { isPlaying: true }, null],
        ["an idle tab", { isPlaying: false }, null],
        ["a client that reports nothing", {}, null],
        ["an age over a week", { lastHeardAgoSeconds: 604_801 }, null],
        ["a negative age", { lastHeardAgoSeconds: -1 }, null],
        ["a fraction", { lastHeardAgoSeconds: 1.5 }, null],
        ["text", { isPlaying: true, lastHeardAgoSeconds: "0" }, null],
        [
            "a group queue",
            { isPlaying: true, lastHeardAgoSeconds: 0, listenTogether: true },
            null,
        ],
    ])("resolves the playback time of %s", (_name, body, expected) => {
        expect(resolveLastPlayedAt(body, now)).toEqual(expected);
    });

    it("writes the playback time in one step without reading the stored row", async () => {
        await save({ isPlaying: false, lastHeardAgoSeconds: 60 });
        const { update, create } = written();
        const age = Date.now() - update.lastPlayedAt.getTime();
        expect(age).toBeGreaterThanOrEqual(60_000);
        expect(age).toBeLessThan(65_000);
        expect(create.lastPlayedAt).toEqual(update.lastPlayedAt);
        mockUpsert.mockClear();
        await save({ isPlaying: false });
        expect(written().update.lastPlayedAt).toBeNull();
        expect(mockFindUnique).not.toHaveBeenCalled();
    });

    it("finds episodes that saving cuts off", async () => {
        const queue = Array.from({ length: 100 }, (_, id) => ({
            id: `t${id}`,
        }));
        const episode = { itemType: "episode", id: "pod:ep" };
        await save({ queue: [...queue, episode] });
        expect(written().update.queue).toHaveLength(100);
        expect(written().update.isMixedQueue).toBe(true);
        mockUpsert.mockClear();
        await save({ queue: [episode, episode] });
        expect(written().update.isMixedQueue).toBe(false);
    });

    it("stores whether the full queue is mixed with each saved queue", async () => {
        await save({ queue: [{ id: "a" }], mixedQueue: true });
        expect(written().update.isMixedQueue).toBe(true);
        mockUpsert.mockClear();
        await save({ queue: [{ id: "a" }], mixedQueue: "yes" });
        expect(written().update.isMixedQueue).toBe(false);
        mockUpsert.mockClear();
        await save({});
        expect(written().update).not.toHaveProperty("isMixedQueue");
    });

    it("clears the playback time while a group owns the queue", async () => {
        await save({ isPlaying: true, listenTogether: true });
        expect(written().update.lastPlayedAt).toBeNull();
        expect(written().create.lastPlayedAt).toBeNull();
    });

    it("stores a shuffle order only when it matches the filtered queue", async () => {
        const queue = [{ id: "a" }, { id: "b" }];
        await save({ queue, shuffleOrder: [1, 0] });
        expect(written().update.shuffleOrder).toEqual([1, 0]);

        mockUpsert.mockClear();
        await save({
            queue: [{ id: "a" }, { title: "dropped" }, { id: "b" }],
            shuffleOrder: [2, 0, 1],
        });
        expect(written().update.shuffleOrder).toBe(
            (PrismaClient as any).DbNull,
        );

        mockUpsert.mockClear();
        await save({ queue });
        expect(written().update.shuffleOrder).toBe(
            (PrismaClient as any).DbNull,
        );

        mockUpsert.mockClear();
        await save({ shuffleOrder: [0] });
        expect(written().update).not.toHaveProperty("shuffleOrder");
    });
});

describe("continuing from another device", () => {
    const lookup = (deviceId?: string) => {
        const pending = request(createRuntimeApp()).get("/continue");
        return deviceId === undefined
            ? pending
            : pending.set("X-Playback-Device-Id", deviceId);
    };
    const snapshot = (queue: Record<string, unknown>[]) => ({
        playbackType: "track",
        trackId: queue[0].id,
        queue,
        currentIndex: 0,
        currentTime: 42,
        isShuffle: false,
        shuffleOrder: null,
        lastPlayedAt: new Date(),
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockFindSnapshots.mockReset().mockResolvedValue([]);
        mockFindTracks.mockReset().mockResolvedValue([]);
        mockLoadAccess.mockReset().mockResolvedValue({
            providers: { tidal: false, youtube: false },
        });
    });

    it("limits and authenticates the lookup before it runs", () => {
        const handlers = getRouteHandlers("get", "/continue");
        expect(handlers[0]).toBe(playbackStateLimiter);
        expect(handlers[1]).toBe(requireAuth);
    });

    it.each([undefined, "  ", "legacy", "legacy-4"])(
        "rejects the device identifier %p",
        async (deviceId) => {
            const response = await lookup(deviceId);
            expect(response.status).toBe(400);
            expect(mockFindSnapshots).not.toHaveBeenCalled();
        },
    );

    it("resolves every entry in one lookup and changes no stored state", async () => {
        mockFindSnapshots.mockResolvedValue([
            snapshot([
                { id: "gone", title: "Gone", duration: 200 },
                {
                    id: "tidal:7",
                    title: "Hi-res",
                    duration: 200,
                    streamSource: "tidal",
                    tidalTrackId: 7,
                },
                { id: "gone", title: "Gone", duration: 200 },
            ]),
        ]);
        const response = await lookup("phone");
        expect(response.body).toMatchObject({
            status: "available",
            snapshot: {
                currentTime: 42,
                items: [
                    { availability: "removed" },
                    { availability: "provider_unavailable" },
                    { availability: "removed" },
                ],
            },
        });
        expect(mockFindTracks).toHaveBeenCalledTimes(1);
        expect(mockFindTracks.mock.calls[0][0].where.id).toEqual({
            in: ["gone"],
        });
        expect(mockLoadAccess).toHaveBeenCalledWith("u1");
        expect(mockLoadPlayablePeerIds).toHaveBeenCalledTimes(1);
        expect(mockUpsert).not.toHaveBeenCalled();
        expect(mockDeleteMany).not.toHaveBeenCalled();
    });

    it("answers without a snapshot when nothing qualifies", async () => {
        const response = await lookup("phone");
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ status: "none" });
        expect(mockFindTracks).not.toHaveBeenCalled();
    });

    it("returns a sanitized error when the lookup fails", async () => {
        mockFindSnapshots.mockRejectedValue(new Error("db down"));
        const response = await lookup("phone");
        expect(response.status).toBe(500);
        expect(response.body).toEqual({
            error: "Failed to find a queue to continue",
        });
    });
});
