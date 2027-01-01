import cors from "cors";
import express, { type Request, type Response } from "express";
import { Prisma } from "@prisma/client";
import request from "supertest";
import { isOriginAllowed } from "../../utils/cors";

jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (_req: Request, _res: Response, next: () => void) =>
        next(),
    requireAdmin: (_req: Request, _res: Response, next: () => void) => next(),
}));

jest.mock("../../middleware/rateLimiter", () => ({
    apiLimiter: (_req: Request, _res: Response, next: () => void) => next(),
    coverArtLimiter: (_req: Request, _res: Response, next: () => void) =>
        next(),
    streamingLimiter: (_req: Request, _res: Response, next: () => void) =>
        next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

const mockConfig = {
    features: { federation: false },
    music: { musicPath: "/music" },
};
jest.mock("../../config", () => ({ config: mockConfig }));

const fsExistsSync = jest.fn();
jest.mock("fs", () => ({
    existsSync: (...args: unknown[]) => fsExistsSync(...args),
}));

const audiobookshelfService = {
    getAllAudiobooks: jest.fn(),
    getAudiobook: jest.fn(),
    searchAudiobooks: jest.fn(),
    streamAudiobook: jest.fn(),
    updateProgress: jest.fn(),
};
jest.mock("../../services/audiobookshelf", () => ({
    audiobookshelfService,
}));

const audiobookCacheService = {
    syncAll: jest.fn(),
    getAudiobook: jest.fn(),
};
jest.mock("../../services/audiobookCache", () => ({
    audiobookCacheService,
}));

const proxyFederatedAudiobookStream = jest.fn();
const proxyFederatedAudiobookCover = jest.fn();
jest.mock("../../services/federationAudiobookProxy", () => ({
    proxyFederatedAudiobookStream,
    proxyFederatedAudiobookCover,
}));

const getSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings,
}));

const prisma = {
    audiobook: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        count: jest.fn(),
    },
    audiobookProgress: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
    },
};
jest.mock("../../utils/db", () => ({
    prisma,
}));

const mockFetch = jest.fn();
(global as any).fetch = (...args: unknown[]) => mockFetch(...args);

import router from "../audiobooks";

function getHandler(path: string, method: "get" | "post" | "delete") {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer) {
        throw new Error(`${method.toUpperCase()} route not found: ${path}`);
    }
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createAppWithCentralCors(allowedOrigins: string[]) {
    const app = express();
    app.use(
        cors({
            origin: (origin, callback) => {
                callback(
                    null,
                    isOriginAllowed(origin, allowedOrigins, "production"),
                );
            },
            credentials: true,
        }),
    );
    app.use("/api/audiobooks", router);
    return app;
}

function createRes() {
    const eventHandlers: Record<string, (...args: unknown[]) => void> = {};
    const res: any = {
        statusCode: 200,
        headersSent: false,
        body: undefined as unknown,
        headers: {} as Record<string, string>,
        sentFilePath: undefined as string | undefined,
        sentFileOptions: undefined as unknown,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            res.headersSent = true;
            return res;
        }),
        send: jest.fn(function (payload: unknown) {
            res.body = payload;
            res.headersSent = true;
            return res;
        }),
        sendFile: jest.fn(function (filePath: string, options: unknown) {
            res.sentFilePath = filePath;
            res.sentFileOptions = options;
            res.headersSent = true;
            return res;
        }),
        setHeader: jest.fn(function (key: string, value: string) {
            res.headers[key] = value;
            return res;
        }),
        end: jest.fn(function () {
            res.headersSent = true;
            return res;
        }),
        on: jest.fn(function (
            event: string,
            handler: (...args: unknown[]) => void,
        ) {
            eventHandlers[event] = handler;
            return res;
        }),
        emit: (event: string, ...args: unknown[]) => {
            if (eventHandlers[event]) {
                eventHandlers[event](...args);
            }
        },
    };
    return res;
}

function createMockStream() {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const stream: any = {
        destroyed: false,
        pipe: jest.fn(),
        destroy: jest.fn(() => {
            stream.destroyed = true;
        }),
        on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
            handlers[event] = handler;
            return stream;
        }),
        emit: (event: string, ...args: unknown[]) => {
            if (handlers[event]) {
                handlers[event](...args);
            }
        },
    };
    return stream;
}

function createPrismaForeignKeyError(constraint?: string) {
    return new Prisma.PrismaClientKnownRequestError("constraint", {
        code: "P2003",
        clientVersion: "test",
        ...(constraint ? { meta: { constraint } } : {}),
    });
}

describe("audiobooks advanced runtime", () => {
    const debugSeriesHandler = getHandler("/debug-series", "get");
    const coverHandler = getHandler("/:id/cover", "get");
    const detailsHandler = getHandler("/:id", "get");
    const streamHandler = getHandler("/:id/stream", "get");
    const progressHandler = getHandler("/:id/progress", "post");
    const deleteProgressHandler = getHandler("/:id/progress", "delete");
    const searchHandler = getHandler("/search", "get");
    const listHandler = getHandler("/", "get");
    const seriesHandler = getHandler("/series/:seriesName", "get");

    beforeEach(() => {
        jest.clearAllMocks();
        mockConfig.features.federation = false;

        getSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://audiobookshelf.local/",
            audiobookshelfApiKey: "abs-token",
            audiobookshelfProgressUserId: "u1",
        });

        prisma.audiobook.findMany.mockResolvedValue([]);
        prisma.audiobook.findUnique.mockResolvedValue(null);
        prisma.audiobook.update.mockResolvedValue({});
        prisma.audiobookProgress.findMany.mockResolvedValue([]);
        prisma.audiobookProgress.findUnique.mockResolvedValue(null);
        prisma.audiobookProgress.upsert.mockResolvedValue({
            currentTime: 0,
            duration: 0,
            isFinished: false,
        });
        prisma.audiobookProgress.deleteMany.mockResolvedValue({ count: 1 });

        audiobookshelfService.getAllAudiobooks.mockResolvedValue([]);
        audiobookshelfService.getAudiobook.mockResolvedValue({
            media: { chapters: [], audioFiles: [] },
        });
        audiobookshelfService.searchAudiobooks.mockResolvedValue([]);
        audiobookshelfService.updateProgress.mockResolvedValue(undefined);
        audiobookCacheService.getAudiobook.mockResolvedValue(null);
        proxyFederatedAudiobookStream.mockResolvedValue(undefined);
        proxyFederatedAudiobookCover.mockResolvedValue(true);

        fsExistsSync.mockReturnValue(false);
        mockFetch.mockReset();
    });

    it("serves federated audiobook reads without Audiobookshelf", async () => {
        mockConfig.features.federation = true;
        getSystemSettings.mockResolvedValue({ audiobookshelfEnabled: false });
        const peer = {
            id: "peer-1",
            name: "Peer One",
            outboundStatus: "ACTIVE",
            baseUrl: "https://peer.example",
            outboundToken: "v2:encrypted-token",
        };
        const book = {
            id: "fed:book-1",
            peerId: "peer-1",
            remoteId: "remote-book-1",
            title: "Peer Book",
            author: "Peer Author",
            narrator: "Peer Narrator",
            description: "Peer description",
            localCoverPath: null,
            coverUrl: "federation",
            duration: 600,
            numTracks: null,
            sections: null,
            publisher: null,
            publishedYear: null,
            isbn: null,
            asin: null,
            language: null,
            libraryId: null,
            series: null,
            seriesSequence: null,
            genres: [],
            lastSyncedAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
            federationPeer: peer,
        };
        prisma.audiobook.findMany.mockResolvedValueOnce([book]);
        prisma.audiobook.findUnique.mockResolvedValue(book);

        const listRes = createRes();
        await listHandler({ user: { id: "u1" }, query: {} } as any, listRes);
        expect(listRes.body).toEqual([
            expect.objectContaining({
                id: "fed:book-1",
                source: "federated",
                peer: { id: "peer-1", name: "Peer One", online: true },
            }),
        ]);

        const detailRes = createRes();
        await detailsHandler(
            { params: { id: "fed:book-1" }, user: { id: "u1" } } as any,
            detailRes,
        );
        expect(detailRes.body).toEqual(
            expect.objectContaining({
                id: "fed:book-1",
                sectionKind: "none",
                sections: [],
                sectionsPlayable: false,
                source: "federated",
                peer: { id: "peer-1", name: "Peer One", online: true },
            }),
        );
        expect(audiobookshelfService.getAudiobook).not.toHaveBeenCalled();
        expect(audiobookCacheService.getAudiobook).not.toHaveBeenCalled();
    });

    it("searches federated audiobooks without Audiobookshelf", async () => {
        mockConfig.features.federation = true;
        getSystemSettings.mockResolvedValue({ audiobookshelfEnabled: false });
        prisma.audiobook.findMany.mockResolvedValueOnce([
            {
                id: "fed:book-1",
                peerId: "peer-1",
                remoteId: "remote-book-1",
                title: "Peer Book",
                author: "Peer Author",
                narrator: null,
                description: null,
                localCoverPath: null,
                coverUrl: "federation",
                duration: 600,
                libraryId: null,
                series: null,
                seriesSequence: null,
                genres: [],
                federationPeer: {
                    id: "peer-1",
                    name: "Peer One",
                    outboundStatus: "ACTIVE",
                },
            },
        ]);

        const res = createRes();
        await searchHandler({ query: { q: "Peer" } } as any, res);

        expect(prisma.audiobook.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ peerId: { not: null } }),
                take: 100,
            }),
        );
        expect(audiobookshelfService.searchAudiobooks).not.toHaveBeenCalled();
        expect(res.body).toEqual([
            expect.objectContaining({
                id: "fed:book-1",
                source: "federated",
                peer: { id: "peer-1", name: "Peer One", online: true },
            }),
        ]);
    });

    it("proxies active federated streams and rejects offline peers", async () => {
        mockConfig.features.federation = true;
        getSystemSettings.mockResolvedValue({ audiobookshelfEnabled: false });
        const row = {
            id: "fed:book-1",
            peerId: "peer-1",
            remoteId: "remote-book-1",
            federationPeer: {
                id: "peer-1",
                name: "Peer One",
                outboundStatus: "ACTIVE",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
            },
        };
        prisma.audiobook.findUnique.mockResolvedValueOnce(row);

        const successRes = createRes();
        await streamHandler(
            {
                params: { id: "fed:book-1" },
                headers: { range: "bytes=10-19" },
                user: { id: "u1" },
            } as any,
            successRes,
        );
        expect(proxyFederatedAudiobookStream).toHaveBeenCalledWith(
            expect.objectContaining({
                remoteId: "remote-book-1",
                peer: row.federationPeer,
            }),
        );

        prisma.audiobook.findUnique.mockResolvedValueOnce({
            ...row,
            federationPeer: {
                ...row.federationPeer,
                outboundStatus: "OFFLINE",
            },
        });
        const offlineRes = createRes();
        await streamHandler(
            {
                params: { id: "fed:book-1" },
                headers: {},
                user: { id: "u1" },
            } as any,
            offlineRes,
        );
        expect(offlineRes.statusCode).toBe(503);
        expect(offlineRes.body).toEqual({
            error: "Federation peer is offline",
            code: "PEER_OFFLINE",
        });
    });

    it("proxies federated covers without Audiobookshelf", async () => {
        mockConfig.features.federation = true;
        getSystemSettings.mockResolvedValue({ audiobookshelfEnabled: false });
        const row = {
            peerId: "peer-1",
            remoteId: "remote-book-1",
            localCoverPath: null,
            coverUrl: "federation",
            federationPeer: {
                id: "peer-1",
                outboundStatus: "ACTIVE",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
            },
        };
        prisma.audiobook.findUnique.mockResolvedValueOnce(row);

        const successRes = createRes();
        await coverHandler(
            { params: { id: "fed:book-1" }, headers: {} } as any,
            successRes,
        );
        expect(proxyFederatedAudiobookCover).toHaveBeenCalledWith(
            expect.objectContaining({
                peer: row.federationPeer,
                remoteId: "remote-book-1",
            }),
        );

        prisma.audiobook.findUnique.mockResolvedValueOnce({
            ...row,
            federationPeer: {
                ...row.federationPeer,
                outboundStatus: "OFFLINE",
            },
        });
        const offlineRes = createRes();
        await coverHandler(
            { params: { id: "fed:book-1" }, headers: {} } as any,
            offlineRes,
        );
        expect(offlineRes.statusCode).toBe(503);
        expect(offlineRes.body).toEqual({
            error: "Federation peer is offline",
            code: "PEER_OFFLINE",
        });
    });

    it("stores federated progress locally without Audiobookshelf write-back", async () => {
        mockConfig.features.federation = true;
        getSystemSettings.mockResolvedValue({ audiobookshelfEnabled: false });
        prisma.audiobook.findUnique.mockResolvedValueOnce({
            peerId: "peer-1",
            title: "Peer Book",
            author: "Peer Author",
            coverUrl: "federation",
            duration: 600,
            libraryId: null,
            localCoverPath: null,
        });
        prisma.audiobookProgress.upsert.mockResolvedValueOnce({
            currentTime: 30,
            duration: 600,
            isFinished: false,
        });

        const res = createRes();
        await progressHandler(
            {
                params: { id: "fed:book-1" },
                body: { currentTime: 30, duration: 600, isFinished: false },
                user: { id: "u1", username: "user1" },
            } as any,
            res,
        );

        expect(res.body).toEqual(expect.objectContaining({ success: true }));
        expect(audiobookshelfService.updateProgress).not.toHaveBeenCalled();
    });

    it("deletes federated progress locally without Audiobookshelf", async () => {
        mockConfig.features.federation = true;
        getSystemSettings.mockResolvedValue({ audiobookshelfEnabled: false });
        prisma.audiobook.findUnique.mockResolvedValueOnce({
            peerId: "peer-1",
        });

        const res = createRes();
        await deleteProgressHandler(
            {
                params: { id: "fed:book-1" },
                user: { id: "u1", username: "user1" },
            } as any,
            res,
        );

        expect(prisma.audiobookProgress.deleteMany).toHaveBeenCalledWith({
            where: { userId: "u1", audiobookshelfId: "fed:book-1" },
        });
        expect(audiobookshelfService.updateProgress).not.toHaveBeenCalled();
        expect(res.body).toEqual({
            success: true,
            message: "Progress removed",
        });
    });

    it("handles debug-series disabled, success, and failure branches", async () => {
        getSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });

        const disabledRes = createRes();
        await debugSeriesHandler({ user: { id: "u1" } } as any, disabledRes);
        expect(disabledRes.statusCode).toBe(400);
        expect(disabledRes.body).toEqual({
            error: "Audiobookshelf not enabled",
        });

        audiobookshelfService.getAllAudiobooks.mockResolvedValueOnce([
            {
                id: "b1",
                title: "Book One",
                media: {
                    metadata: {
                        title: "Book One",
                        series: [{ name: "Series A", sequence: "1" }],
                        seriesName: "Series A",
                        seriesSequence: "1",
                    },
                },
            },
            {
                id: "b2",
                title: "Book Two",
                media: {
                    metadata: {
                        title: "Book Two",
                    },
                },
            },
        ]);

        const successRes = createRes();
        await debugSeriesHandler({ user: { id: "u1" } } as any, successRes);
        expect(successRes.statusCode).toBe(200);
        expect(successRes.body).toEqual(
            expect.objectContaining({
                totalBooks: 2,
                booksWithSeriesCount: 1,
                fullSampleWithSeries: {
                    id: "b1",
                    media: expect.any(Object),
                },
            }),
        );

        audiobookshelfService.getAllAudiobooks.mockRejectedValueOnce(
            new Error("debug fetch failed"),
        );
        const errorRes = createRes();
        await debugSeriesHandler({ user: { id: "u1" } } as any, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({ error: "Internal server error" });
    });

    it("allows audiobook cover preflight through the central CORS allowlist", async () => {
        const origin = "https://app.example";
        const response = await request(createAppWithCentralCors([origin]))
            .options("/api/audiobooks/book-1/cover")
            .set("Origin", origin)
            .set("Access-Control-Request-Method", "GET");

        expect(response.status).toBe(204);
        expect(response.headers["access-control-allow-origin"]).toBe(origin);
        expect(response.headers["access-control-allow-credentials"]).toBe(
            "true",
        );
    });

    it("does not reflect a disallowed audiobook cover preflight origin", async () => {
        const response = await request(
            createAppWithCentralCors(["https://app.example"]),
        )
            .options("/api/audiobooks/book-1/cover")
            .set("Origin", "https://evil.example")
            .set("Access-Control-Request-Method", "GET");

        expect(response.headers["access-control-allow-origin"]).toBeUndefined();
        expect(
            response.headers["access-control-allow-credentials"],
        ).toBeUndefined();
    });

    it("serves local cover paths and fallback disk covers", async () => {
        prisma.audiobook.findUnique
            .mockResolvedValueOnce({
                localCoverPath: "/music/cover-cache/audiobooks/book-1.jpg",
                coverUrl: null,
            })
            .mockResolvedValueOnce({ localCoverPath: null, coverUrl: null });

        fsExistsSync.mockImplementation(
            (targetPath: string) =>
                targetPath === "/music/cover-cache/audiobooks/book-1.jpg" ||
                targetPath === "/music/cover-cache/audiobooks/book-2.jpg",
        );

        const localRes = createRes();
        await coverHandler(
            {
                params: { id: "book-1" },
                headers: { origin: "https://app.example" },
            } as any,
            localRes,
        );
        expect(localRes.statusCode).toBe(200);
        expect(localRes.sentFilePath).toBe("book-1.jpg");
        expect(localRes.sentFileOptions).toEqual({
            dotfiles: "ignore",
            root: "/music/cover-cache/audiobooks",
        });
        expect(localRes.headers["Cache-Control"]).toBe(
            "public, max-age=31536000, immutable",
        );

        const fallbackRes = createRes();
        await coverHandler(
            { params: { id: "book-2" }, headers: {} } as any,
            fallbackRes,
        );

        expect(prisma.audiobook.update).toHaveBeenCalledWith({
            where: { id: "book-2" },
            data: {
                localCoverPath: "/music/cover-cache/audiobooks/book-2.jpg",
            },
        });
        expect(fallbackRes.sentFilePath).toBe("book-2.jpg");
    });

    it("proxies cover from audiobookshelf and handles proxy miss/error", async () => {
        prisma.audiobook.findUnique
            .mockResolvedValueOnce({
                localCoverPath: null,
                coverUrl: "items/covers/book-3.jpg",
            })
            .mockResolvedValueOnce({
                localCoverPath: null,
                coverUrl: "items/covers/book-4.jpg",
            })
            .mockResolvedValueOnce({ localCoverPath: null, coverUrl: null });

        mockFetch.mockResolvedValueOnce(
            new Response(Uint8Array.from([1, 2, 3]), {
                status: 200,
                headers: { "content-type": "image/png" },
            }),
        );

        const proxyRes = createRes();
        await coverHandler(
            {
                params: { id: "book-3" },
                headers: { origin: "https://app.example" },
            } as any,
            proxyRes,
        );

        expect(mockFetch).toHaveBeenCalledWith(
            "http://audiobookshelf.local/api/items/covers/book-3.jpg",
            {
                headers: {
                    Authorization: "Bearer abs-token",
                },
                signal: expect.any(AbortSignal),
            },
        );
        expect(proxyRes.statusCode).toBe(200);
        expect(proxyRes.body).toEqual(Buffer.from([1, 2, 3]));
        expect(proxyRes.headers["Content-Type"]).toBe("image/png");
        expect(proxyRes.headers["Cache-Control"]).toBe("public, max-age=86400");

        mockFetch.mockRejectedValueOnce(new Error("proxy down"));
        const proxyMissRes = createRes();
        await coverHandler(
            { params: { id: "book-4" }, headers: {} } as any,
            proxyMissRes,
        );
        expect(proxyMissRes.statusCode).toBe(404);
        expect(proxyMissRes.body).toEqual({ error: "Cover not found" });

        const noCoverRes = createRes();
        await coverHandler(
            { params: { id: "book-5" }, headers: {} } as any,
            noCoverRes,
        );
        expect(noCoverRes.statusCode).toBe(404);
        expect(noCoverRes.body).toEqual({ error: "Cover not found" });
    });

    it("returns 500 when cover lookup throws unexpectedly", async () => {
        prisma.audiobook.findUnique.mockRejectedValueOnce(
            new Error("cover db failed"),
        );

        const res = createRes();
        await coverHandler(
            { params: { id: "book-err" }, headers: {} } as any,
            res,
        );

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to serve cover",
        });
    });

    it("returns playable seek targets for multi-file parts", async () => {
        prisma.audiobook.findUnique.mockResolvedValueOnce({
            id: "book-parts",
            title: "Parted Book",
            author: "Author",
            narrator: null,
            description: null,
            localCoverPath: null,
            coverUrl: null,
            duration: 1200,
            numTracks: 2,
            sections: {
                kind: "parts",
                sections: [
                    { index: 0, title: "Part One", startSeconds: 0 },
                    { index: 1, title: "Part Two", startSeconds: 600 },
                ],
            },
            publisher: null,
            publishedYear: null,
            genres: [],
            isbn: null,
            asin: null,
            language: null,
            series: null,
            seriesSequence: null,
            libraryId: "lib-1",
            lastSyncedAt: new Date(),
        });

        const res = createRes();
        await detailsHandler(
            { params: { id: "book-parts" }, user: { id: "u1" } } as any,
            res,
        );

        expect(res.body).toEqual(
            expect.objectContaining({
                sectionKind: "parts",
                sections: [
                    { index: 0, title: "Part One", startSeconds: 0 },
                    { index: 1, title: "Part Two", startSeconds: 600 },
                ],
                sectionsPlayable: true,
            }),
        );
        expect(audiobookshelfService.getAudiobook).not.toHaveBeenCalled();
    });

    it("serves fresh audiobook details only from cache and handles disabled/error states", async () => {
        getSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });
        const disabledRes = createRes();
        await detailsHandler(
            { params: { id: "book-1" }, user: { id: "u1" } } as any,
            disabledRes,
        );
        expect(disabledRes.statusCode).toBe(200);
        expect(disabledRes.body).toEqual({ configured: false, enabled: false });

        const playedAt = new Date("2026-01-18T10:00:00.000Z");
        prisma.audiobook.findUnique.mockResolvedValueOnce({
            id: "book-1",
            title: "Cached Title",
            author: null,
            narrator: "Narrator",
            description: "Desc",
            localCoverPath: "/cache/book-1.jpg",
            coverUrl: null,
            duration: 200,
            numTracks: 1,
            sections: {
                kind: "chapters",
                sections: [
                    { index: 0, title: "Opening", startSeconds: 0 },
                    { index: 1, title: "Middle", startSeconds: 100 },
                ],
            },
            publisher: "Publisher",
            publishedYear: 2024,
            genres: ["Fiction"],
            isbn: "isbn-1",
            asin: "asin-1",
            language: "en",
            libraryId: "lib-1",
            lastSyncedAt: new Date(),
        });
        prisma.audiobookProgress.findUnique.mockResolvedValueOnce({
            currentTime: 50,
            duration: 200,
            isFinished: false,
            lastPlayedAt: playedAt,
        });

        const detailRes = createRes();
        await detailsHandler(
            { params: { id: "book-1" }, user: { id: "u1" } } as any,
            detailRes,
        );

        expect(audiobookCacheService.getAudiobook).not.toHaveBeenCalled();
        expect(audiobookshelfService.getAudiobook).not.toHaveBeenCalled();
        expect(detailRes.statusCode).toBe(200);
        expect(detailRes.body).toEqual(
            expect.objectContaining({
                id: "book-1",
                author: "Unknown Author",
                coverUrl: "/audiobooks/book-1/cover",
                sectionKind: "chapters",
                sections: [
                    { index: 0, title: "Opening", startSeconds: 0 },
                    { index: 1, title: "Middle", startSeconds: 100 },
                ],
                sectionsPlayable: true,
                publisher: "Publisher",
                publishedYear: 2024,
                genres: ["Fiction"],
                isbn: "isbn-1",
                asin: "asin-1",
                language: "en",
                progress: {
                    currentTime: 50,
                    progress: 25,
                    isFinished: false,
                    lastPlayedAt: playedAt,
                },
            }),
        );

        prisma.audiobook.findUnique.mockRejectedValueOnce(
            new Error("details exploded"),
        );
        const errorRes = createRes();
        await detailsHandler(
            { params: { id: "book-err" }, user: { id: "u1" } } as any,
            errorRes,
        );
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to fetch audiobook",
        });
    });

    it("refreshes a fresh local row with unknown sections and serves the backfill", async () => {
        prisma.audiobook.findUnique.mockResolvedValueOnce({
            id: "book-unknown",
            title: "Before Backfill",
            peerId: null,
            sections: null,
            lastSyncedAt: new Date(),
        });
        audiobookCacheService.getAudiobook.mockResolvedValueOnce({
            id: "book-unknown",
            title: "After Backfill",
            author: "Author",
            narrator: null,
            description: null,
            localCoverPath: null,
            coverUrl: null,
            duration: 1200,
            numTracks: 1,
            sections: {
                kind: "chapters",
                sections: [
                    { index: 0, title: "First", startSeconds: 0 },
                    { index: 1, title: "Second", startSeconds: 600 },
                ],
            },
            publisher: null,
            publishedYear: null,
            genres: [],
            isbn: null,
            asin: null,
            language: null,
            series: null,
            seriesSequence: null,
            libraryId: "lib-1",
            lastSyncedAt: new Date(),
        });

        const res = createRes();
        await detailsHandler(
            { params: { id: "book-unknown" }, user: { id: "u1" } } as any,
            res,
        );

        expect(audiobookCacheService.getAudiobook).toHaveBeenCalledTimes(1);
        expect(audiobookCacheService.getAudiobook).toHaveBeenCalledWith(
            "book-unknown",
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                title: "After Backfill",
                sectionKind: "chapters",
                sections: [
                    { index: 0, title: "First", startSeconds: 0 },
                    { index: 1, title: "Second", startSeconds: 600 },
                ],
            }),
        );
    });

    it("refreshes stale local rows before serving details", async () => {
        prisma.audiobook.findUnique.mockResolvedValueOnce({
            id: "book-stale",
            title: "Stale",
            peerId: null,
            sections: { kind: "none", sections: [] },
            lastSyncedAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
        });
        audiobookCacheService.getAudiobook.mockResolvedValueOnce({
            id: "book-stale",
            title: "Refreshed",
            author: "Author",
            narrator: null,
            description: null,
            localCoverPath: null,
            coverUrl: null,
            duration: 1200,
            numTracks: 1,
            sections: { kind: "none", sections: [] },
            publisher: null,
            publishedYear: null,
            genres: [],
            isbn: null,
            asin: null,
            language: null,
            series: null,
            seriesSequence: null,
            libraryId: "lib-1",
            lastSyncedAt: new Date(),
        });

        const res = createRes();
        await detailsHandler(
            { params: { id: "book-stale" }, user: { id: "u1" } } as any,
            res,
        );

        expect(audiobookCacheService.getAudiobook).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(200);
        expect(res.body.title).toBe("Refreshed");
    });

    it("backfills a missing local row and preserves 404 when ABS has no result", async () => {
        prisma.audiobook.findUnique.mockResolvedValueOnce(null);
        audiobookCacheService.getAudiobook.mockResolvedValueOnce({
            id: "book-missing",
            title: "Backfilled",
            author: "Author",
            narrator: null,
            description: null,
            localCoverPath: null,
            coverUrl: null,
            duration: 1200,
            numTracks: 1,
            sections: { kind: "none", sections: [] },
            publisher: null,
            publishedYear: null,
            genres: [],
            isbn: null,
            asin: null,
            language: null,
            series: null,
            seriesSequence: null,
            libraryId: "lib-1",
            lastSyncedAt: new Date(),
        });

        const backfilledRes = createRes();
        await detailsHandler(
            { params: { id: "book-missing" }, user: { id: "u1" } } as any,
            backfilledRes,
        );

        expect(audiobookCacheService.getAudiobook).toHaveBeenCalledTimes(1);
        expect(backfilledRes.statusCode).toBe(200);
        expect(backfilledRes.body.title).toBe("Backfilled");

        prisma.audiobook.findUnique.mockResolvedValueOnce(null);
        audiobookCacheService.getAudiobook.mockResolvedValueOnce(null);
        const missingRes = createRes();
        await detailsHandler(
            { params: { id: "book-404" }, user: { id: "u1" } } as any,
            missingRes,
        );

        expect(audiobookCacheService.getAudiobook).toHaveBeenCalledTimes(2);
        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.body).toEqual({ error: "Audiobook not found" });
    });

    it("streams audiobook content with headers/defaults and handles failures", async () => {
        getSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });
        const disabledRes = createRes();
        await streamHandler(
            {
                params: { id: "stream-1" },
                headers: {},
                user: { id: "u1" },
            } as any,
            disabledRes,
        );
        expect(disabledRes.statusCode).toBe(503);
        expect(disabledRes.body).toEqual({
            error: "Audiobookshelf is not configured",
        });

        const stream = createMockStream();
        audiobookshelfService.streamAudiobook.mockResolvedValueOnce({
            stream,
            headers: {
                "content-type": "audio/flac",
                "content-length": "1234",
                "content-range": "bytes 0-10/100",
            },
            status: 206,
        });

        const successRes = createRes();
        const successReq = {
            params: { id: "stream-2" },
            headers: { range: "bytes=0-10" },
            user: { id: "u1" },
        } as any;
        await streamHandler(successReq, successRes);

        expect(audiobookshelfService.streamAudiobook).toHaveBeenCalledWith(
            "stream-2",
            "bytes=0-10",
            { request: successReq, response: successRes },
        );
        expect(successRes.statusCode).toBe(206);
        expect(successRes.headers["Content-Type"]).toBe("audio/flac");
        expect(successRes.headers["Content-Length"]).toBe("1234");
        expect(successRes.headers["Accept-Ranges"]).toBe("bytes");
        expect(successRes.headers["Content-Range"]).toBe("bytes 0-10/100");
        expect(stream.pipe).toHaveBeenCalledWith(successRes);

        successRes.emit("close");
        expect(stream.destroy).toHaveBeenCalled();

        const unsatisfiableStream = createMockStream();
        audiobookshelfService.streamAudiobook.mockResolvedValueOnce({
            stream: unsatisfiableStream,
            headers: {
                "accept-ranges": "bytes",
                "content-length": "0",
                "content-range": "bytes */100",
            },
            status: 416,
        });
        const unsatisfiableRes = createRes();
        await streamHandler(
            {
                params: { id: "stream-416" },
                headers: { range: "bytes=100-" },
                user: { id: "u1" },
            } as any,
            unsatisfiableRes,
        );
        expect(unsatisfiableRes.statusCode).toBe(416);
        expect(unsatisfiableRes.headers["Content-Type"]).toBeUndefined();
        expect(unsatisfiableRes.headers["Content-Length"]).toBe("0");
        expect(unsatisfiableRes.headers["Accept-Ranges"]).toBe("bytes");
        expect(unsatisfiableRes.headers["Content-Range"]).toBe("bytes */100");

        const defaultStream = createMockStream();
        audiobookshelfService.streamAudiobook.mockResolvedValueOnce({
            stream: defaultStream,
            headers: {},
            status: undefined,
        });

        const defaultRes = createRes();
        await streamHandler(
            {
                params: { id: "stream-3" },
                headers: {},
                user: { id: "u1" },
            } as any,
            defaultRes,
        );

        expect(defaultRes.statusCode).toBe(200);
        expect(defaultRes.headers["Content-Type"]).toBe("audio/mpeg");
        expect(defaultRes.headers["Accept-Ranges"]).toBe("bytes");

        const errorStream = createMockStream();
        audiobookshelfService.streamAudiobook.mockResolvedValueOnce({
            stream: errorStream,
            headers: {},
            status: undefined,
        });
        const streamErrorRes = createRes();
        await streamHandler(
            {
                params: { id: "stream-4" },
                headers: {},
                user: { id: "u1" },
            } as any,
            streamErrorRes,
        );
        errorStream.emit("error", new Error("stream write failed"));
        expect(streamErrorRes.statusCode).toBe(500);
        expect(streamErrorRes.body).toEqual({
            error: "Failed to stream audiobook",
        });

        const postHeaderStream = createMockStream();
        audiobookshelfService.streamAudiobook.mockResolvedValueOnce({
            stream: postHeaderStream,
            headers: {},
            status: undefined,
        });
        const headersSentRes = createRes();
        await streamHandler(
            {
                params: { id: "stream-5" },
                headers: {},
                user: { id: "u1" },
            } as any,
            headersSentRes,
        );
        headersSentRes.headersSent = true;
        postHeaderStream.emit("error", new Error("late error"));
        expect(headersSentRes.end).toHaveBeenCalled();

        audiobookshelfService.streamAudiobook.mockRejectedValueOnce(
            new Error("service stream failed"),
        );
        const catchRes = createRes();
        await streamHandler(
            {
                params: { id: "stream-6" },
                headers: {},
                user: { id: "u1" },
            } as any,
            catchRes,
        );
        expect(catchRes.statusCode).toBe(500);
        expect(catchRes.body).toEqual({
            error: "Failed to stream audiobook",
        });
    });

    it("updates progress with sanitization/fallbacks and handles sync/error branches", async () => {
        getSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });
        const disabledRes = createRes();
        await progressHandler(
            {
                params: { id: "book-1" },
                body: { currentTime: 1, duration: 2, isFinished: false },
                user: { id: "u1", username: "user1" },
            } as any,
            disabledRes,
        );
        expect(disabledRes.statusCode).toBe(200);
        expect(disabledRes.body).toEqual({
            success: false,
            message: "Audiobookshelf is not configured",
        });
        expect(prisma.audiobook.findUnique).not.toHaveBeenCalled();

        prisma.audiobook.findUnique.mockResolvedValueOnce({
            title: "Cached Title",
            author: "Cached Author",
            coverUrl: "covers/book-2.jpg",
            duration: 360,
            libraryId: "lib-1",
            localCoverPath: null,
        });
        prisma.audiobookProgress.findUnique.mockResolvedValueOnce({
            title: "Existing Title",
            author: "Existing Author",
            coverUrl: "existing-cover.jpg",
            duration: 120,
        });
        prisma.audiobookProgress.upsert.mockResolvedValueOnce({
            currentTime: 0,
            duration: 360,
            isFinished: true,
        });

        const successRes = createRes();
        await progressHandler(
            {
                params: { id: "book-2" },
                body: {
                    currentTime: -5,
                    duration: Number.NaN,
                    isFinished: true,
                },
                user: { id: "u1", username: "user1" },
            } as any,
            successRes,
        );

        expect(prisma.audiobookProgress.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    title: "Cached Title",
                    author: "Cached Author",
                    coverUrl: "covers/book-2.jpg",
                    currentTime: 0,
                    duration: 360,
                    isFinished: true,
                }),
                update: expect.objectContaining({
                    currentTime: 0,
                    duration: 360,
                    isFinished: true,
                }),
            }),
        );
        expect(audiobookshelfService.updateProgress).toHaveBeenCalledWith(
            "book-2",
            0,
            360,
            true,
            expect.objectContaining({ audiobookshelfApiKey: "abs-token" }),
        );
        expect(successRes.statusCode).toBe(200);
        expect(successRes.body).toEqual({
            success: true,
            progress: {
                currentTime: 0,
                progress: 0,
                isFinished: true,
            },
        });

        prisma.audiobook.findUnique.mockResolvedValueOnce(null);
        prisma.audiobookProgress.findUnique.mockResolvedValueOnce({
            title: "Saved Title",
            author: "Saved Author",
            coverUrl: "saved-cover.jpg",
            duration: 240,
        });
        prisma.audiobookProgress.upsert.mockResolvedValueOnce({
            currentTime: 60,
            duration: 240,
            isFinished: false,
        });
        audiobookshelfService.updateProgress.mockRejectedValueOnce(
            new Error("remote sync failed"),
        );

        const syncFailRes = createRes();
        await progressHandler(
            {
                params: { id: "book-3" },
                body: { currentTime: 60, duration: 0, isFinished: false },
                user: { id: "u1", username: "user1" },
            } as any,
            syncFailRes,
        );

        expect(prisma.audiobookProgress.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    title: "Saved Title",
                    author: "Saved Author",
                    coverUrl: "saved-cover.jpg",
                    duration: 240,
                }),
            }),
        );
        expect(syncFailRes.statusCode).toBe(200);
        expect(syncFailRes.body).toEqual({
            success: true,
            progress: {
                currentTime: 60,
                progress: 25,
                isFinished: false,
            },
        });

        prisma.audiobook.findUnique.mockRejectedValueOnce(
            new Error("progress failed"),
        );
        const errorRes = createRes();
        await progressHandler(
            {
                params: { id: "book-4" },
                body: { currentTime: 10, duration: 100 },
                user: { id: "u1", username: "user1" },
            } as any,
            errorRes,
        );

        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to update progress",
        });
    });

    it("maps only a named audiobook progress foreign key violation to 404", async () => {
        prisma.audiobook.findUnique.mockResolvedValue({
            title: "Cached Title",
            author: "Cached Author",
            coverUrl: null,
            duration: 360,
            libraryId: "lib-1",
            localCoverPath: null,
        });
        prisma.audiobookProgress.upsert
            .mockRejectedValueOnce(
                createPrismaForeignKeyError(
                    "AudiobookProgress_audiobookshelfId_fkey",
                ),
            )
            .mockRejectedValueOnce(createPrismaForeignKeyError());

        const missingRes = createRes();
        await progressHandler(
            {
                params: { id: "deleted-book" },
                body: { currentTime: 10, duration: 100 },
                user: { id: "u1", username: "user1" },
            } as any,
            missingRes,
        );

        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.body).toEqual({ error: "Audiobook not found" });

        const errorRes = createRes();
        await progressHandler(
            {
                params: { id: "book-write-error" },
                body: { currentTime: 10, duration: 100 },
                user: { id: "u1", username: "user1" },
            } as any,
            errorRes,
        );

        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to update progress",
        });
    });

    it("deletes progress with disabled, success, remote-failure, and error paths", async () => {
        getSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });
        const disabledRes = createRes();
        await deleteProgressHandler(
            {
                params: { id: "book-1" },
                user: { id: "u1", username: "user1" },
            } as any,
            disabledRes,
        );
        expect(disabledRes.statusCode).toBe(200);
        expect(disabledRes.body).toEqual({
            success: false,
            message: "Audiobookshelf is not configured",
        });

        const successRes = createRes();
        await deleteProgressHandler(
            {
                params: { id: "book-2" },
                user: { id: "u1", username: "user1" },
            } as any,
            successRes,
        );
        expect(prisma.audiobookProgress.deleteMany).toHaveBeenCalledWith({
            where: {
                userId: "u1",
                audiobookshelfId: "book-2",
            },
        });
        expect(audiobookshelfService.updateProgress).toHaveBeenCalledWith(
            "book-2",
            0,
            0,
            false,
            expect.objectContaining({ audiobookshelfApiKey: "abs-token" }),
        );
        expect(successRes.statusCode).toBe(200);
        expect(successRes.body).toEqual({
            success: true,
            message: "Progress removed",
        });

        audiobookshelfService.updateProgress.mockRejectedValueOnce(
            new Error("reset failed"),
        );
        const remoteFailRes = createRes();
        await deleteProgressHandler(
            {
                params: { id: "book-3" },
                user: { id: "u1", username: "user1" },
            } as any,
            remoteFailRes,
        );
        expect(remoteFailRes.statusCode).toBe(200);
        expect(remoteFailRes.body).toEqual({
            success: true,
            message: "Progress removed",
        });

        prisma.audiobookProgress.deleteMany.mockRejectedValueOnce(
            new Error("delete failed"),
        );
        const errorRes = createRes();
        await deleteProgressHandler(
            {
                params: { id: "book-4" },
                user: { id: "u1", username: "user1" },
            } as any,
            errorRes,
        );
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to remove progress",
        });
    });

    it("covers search/list/series non-happy branches", async () => {
        getSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });
        const searchDisabledRes = createRes();
        await searchHandler(
            { query: { q: "dune" }, user: { id: "u1" } } as any,
            searchDisabledRes,
        );
        expect(searchDisabledRes.statusCode).toBe(200);
        expect(searchDisabledRes.body).toEqual([]);

        audiobookshelfService.searchAudiobooks.mockRejectedValueOnce(
            new Error("search failed"),
        );
        const searchErrorRes = createRes();
        await searchHandler(
            { query: { q: "dune" }, user: { id: "u1" } } as any,
            searchErrorRes,
        );
        expect(searchErrorRes.statusCode).toBe(500);
        expect(searchErrorRes.body).toEqual({
            error: "Failed to search audiobooks",
        });

        prisma.audiobook.findMany.mockResolvedValueOnce([]);
        const listRes = createRes();
        await listHandler({ user: { id: "u1" } } as any, listRes);
        expect(prisma.audiobookProgress.findMany).not.toHaveBeenCalled();
        expect(listRes.statusCode).toBe(200);
        expect(listRes.body).toEqual([]);

        prisma.audiobook.findMany.mockRejectedValueOnce(
            new Error("list failed"),
        );
        const listErrorRes = createRes();
        await listHandler({ user: { id: "u1" } } as any, listErrorRes);
        expect(listErrorRes.statusCode).toBe(500);
        expect(listErrorRes.body).toEqual({
            error: "Failed to fetch audiobooks",
        });

        prisma.audiobook.findMany.mockRejectedValueOnce(
            new Error("series failed"),
        );
        const seriesErrorRes = createRes();
        await seriesHandler(
            {
                params: { seriesName: encodeURIComponent("Series Name") },
                user: { id: "u1" },
            } as any,
            seriesErrorRes,
        );
        expect(seriesErrorRes.statusCode).toBe(500);
        expect(seriesErrorRes.body).toEqual({
            error: "Failed to fetch series",
        });
    });
});
