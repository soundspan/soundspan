import express from "express";
import fs from "fs";
import os from "os";
import path from "path";
import request from "supertest";

export {};

const mockTempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "soundspan-audiobook-cover-"),
);
const mockMusicPath = path.join(mockTempRoot, "music");

const mockRequireAuthOrToken = jest.fn(
    async (req: any, res: any, next: any) => {
        if (req.headers["x-test-user"]) {
            req.user = { id: "user-1", username: "tester", role: "user" };
            return next();
        }
        return res.status(401).json({ error: "Not authenticated" });
    },
);

jest.mock("../middleware/auth", () => ({
    requireAuthOrToken: (req: any, res: any, next: any) =>
        mockRequireAuthOrToken(req, res, next),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
}));

jest.mock("../middleware/rateLimiter", () => ({
    apiLimiter: (_req: any, _res: any, next: any) => next(),
    coverArtLimiter: (_req: any, _res: any, next: any) => next(),
    streamingLimiter: (_req: any, _res: any, next: any) => next(),
}));

jest.mock("../utils/logger", () => {
    const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    return { logger };
});

const mockAudiobookshelfService = {
    getAllAudiobooks: jest.fn(),
    getAudiobook: jest.fn(),
    searchAudiobooks: jest.fn(),
    streamAudiobook: jest.fn(),
    updateProgress: jest.fn(),
};
jest.mock("../services/audiobookshelf", () => ({
    audiobookshelfService: mockAudiobookshelfService,
}));

const mockAudiobookCacheService = {
    syncAll: jest.fn(),
    getAudiobook: jest.fn(),
};
jest.mock("../services/audiobookCache", () => ({
    audiobookCacheService: mockAudiobookCacheService,
}));

const mockNotificationService = {
    notifySystem: jest.fn(),
};
jest.mock("../services/notificationService", () => ({
    notificationService: mockNotificationService,
}));

const mockGetSystemSettings = jest.fn(async () => ({}));
jest.mock("../utils/systemSettings", () => ({
    getSystemSettings: mockGetSystemSettings,
}));

const mockPrisma = {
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
jest.mock("../utils/db", () => ({
    prisma: mockPrisma,
}));

const mockConfig: {
    features: { federation: boolean };
    music: { musicPath: string };
    secretsDbOnly: boolean;
    audiobookshelf: { url: string; apiKey: string } | undefined;
} = {
    features: {
        federation: false,
    },
    music: {
        musicPath: mockMusicPath,
    },
    secretsDbOnly: false,
    audiobookshelf: undefined,
};
jest.mock("../config", () => ({ config: mockConfig }));

import audiobooksRouter from "../routes/audiobooks";

function buildApp() {
    const app = express();
    app.use(express.json());
    app.use("/api/audiobooks", audiobooksRouter);
    return app;
}

function writeCover(filePath: string, contents: Buffer): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
}

describe("audiobook cover authorization and path containment", () => {
    const originalFetch = global.fetch;
    const fetchMock = jest.fn();

    beforeEach(() => {
        jest.clearAllMocks();
        global.fetch = fetchMock;
        fs.rmSync(mockMusicPath, { recursive: true, force: true });
        fs.rmSync(path.join(mockTempRoot, "secrets"), {
            recursive: true,
            force: true,
        });
        fs.mkdirSync(mockMusicPath, { recursive: true });
        mockPrisma.audiobook.findUnique.mockResolvedValue(null);
        mockPrisma.audiobook.update.mockResolvedValue({});
        mockGetSystemSettings.mockResolvedValue({});
        mockConfig.audiobookshelf = undefined;
    });

    afterAll(() => {
        global.fetch = originalFetch;
        fs.rmSync(mockTempRoot, { recursive: true, force: true });
    });

    it("rejects unauthenticated cover requests", async () => {
        const response = await request(buildApp()).get(
            "/api/audiobooks/book-1/cover",
        );

        expect(response.status).toBe(401);
        expect(response.body).toEqual({ error: "Not authenticated" });
    });

    it("rejects path traversal in the audiobook ID", async () => {
        const secretBytes = Buffer.from("known-secret-image-bytes");
        writeCover(
            path.join(mockTempRoot, "secrets", "secret.jpg"),
            secretBytes,
        );

        const response = await request(buildApp())
            .get("/api/audiobooks/%2e%2e%2f%2e%2e%2fsecrets%2fsecret/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: "Invalid audiobook ID" });
        expect(
            Buffer.isBuffer(response.body) && response.body.equals(secretBytes),
        ).toBe(false);
    });

    it("serves and back-fills a valid fallback cover", async () => {
        const coverBytes = Buffer.from("fallback-cover-bytes");
        const fallbackPath = path.join(
            mockMusicPath,
            "cover-cache",
            "audiobooks",
            "book-1.jpg",
        );
        writeCover(fallbackPath, coverBytes);

        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(200);
        expect(response.body).toEqual(coverBytes);
        expect(mockPrisma.audiobook.update).toHaveBeenCalledWith({
            where: { id: "book-1" },
            data: { localCoverPath: fallbackPath },
        });
    });

    it("does not reflect arbitrary request origins on served covers", async () => {
        const coverBytes = Buffer.from("fallback-cover-bytes");
        writeCover(
            path.join(mockMusicPath, "cover-cache", "audiobooks", "book-1.jpg"),
            coverBytes,
        );

        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes")
            .set("Origin", "https://evil.example");

        expect(response.status).toBe(200);
        // CORS headers are owned by the app-level cors() allowlist
        // middleware; the route handler must not reflect the origin itself.
        expect(response.headers["access-control-allow-origin"]).toBeUndefined();
        expect(
            response.headers["access-control-allow-credentials"],
        ).toBeUndefined();
    });

    it("serves a valid cover from the database path", async () => {
        const coverBytes = Buffer.from("database-cover-bytes");
        const localCoverPath = path.join(
            mockMusicPath,
            "cover-cache",
            "audiobooks",
            "db-cover.jpg",
        );
        writeCover(localCoverPath, coverBytes);
        mockPrisma.audiobook.findUnique.mockResolvedValue({
            localCoverPath,
            coverUrl: null,
        });

        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(200);
        expect(response.body).toEqual(coverBytes);
        expect(mockPrisma.audiobook.update).not.toHaveBeenCalled();
    });

    it("returns 404 when no cover is available", async () => {
        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "Cover not found" });
    });

    it("proxies a normal small remote cover", async () => {
        const coverBytes = Buffer.from("remote-cover-bytes");
        mockPrisma.audiobook.findUnique.mockResolvedValue({
            localCoverPath: null,
            coverUrl: "items/book-1/cover",
        });
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "https://audiobooks.example",
            audiobookshelfApiKey: "abs-key",
        });
        fetchMock.mockResolvedValue(
            new Response(coverBytes, {
                status: 200,
                headers: { "content-type": "image/jpeg" },
            }),
        );

        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(200);
        expect(response.body).toEqual(coverBytes);
    });

    it.each([
        {
            name: "the saved pair when both sources are complete",
            saved: { url: "https://saved.example/", apiKey: "saved-key" },
            expected: { origin: "https://saved.example", apiKey: "saved-key" },
        },
        {
            name: "the environment pair with only the default saved URL",
            saved: { url: "http://localhost:13378", apiKey: null },
            expected: { origin: "https://env.example", apiKey: "env-key" },
        },
        {
            name: "the environment pair with another saved URL and no saved key",
            saved: { url: "https://saved.example", apiKey: null },
            expected: { origin: "https://env.example", apiKey: "env-key" },
        },
        {
            name: "the environment pair with a saved key and no saved URL",
            saved: { url: null, apiKey: "saved-key" },
            expected: { origin: "https://env.example", apiKey: "env-key" },
        },
    ])("requests a remote cover with $name", async ({ saved, expected }) => {
        mockConfig.audiobookshelf = {
            url: "https://env.example/",
            apiKey: "env-key",
        };
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: saved.url,
            audiobookshelfApiKey: saved.apiKey,
        });
        mockPrisma.audiobook.findUnique.mockResolvedValue({
            localCoverPath: null,
            coverUrl: "items/book-1/cover",
        });
        fetchMock.mockResolvedValue(new Response("remote-cover-bytes"));

        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            `${expected.origin}/api/items/book-1/cover`,
            expect.objectContaining({
                headers: { Authorization: `Bearer ${expected.apiKey}` },
            }),
        );
    });

    describe("while Audiobookshelf is disabled", () => {
        beforeEach(() => {
            mockConfig.audiobookshelf = {
                url: "https://env.example",
                apiKey: "env-key",
            };
            mockGetSystemSettings.mockResolvedValue({
                audiobookshelfEnabled: false,
                audiobookshelfUrl: "https://saved.example",
                audiobookshelfApiKey: "saved-key",
            });
            mockPrisma.audiobook.findUnique.mockResolvedValue({
                localCoverPath: null,
                coverUrl: "items/book-1/cover",
            });
            fetchMock.mockResolvedValue(new Response("remote-cover-bytes"));
        });

        it("returns 404 for a remote cover without a request", async () => {
            const response = await request(buildApp())
                .get("/api/audiobooks/book-1/cover")
                .set("x-test-user", "yes");

            expect(response.status).toBe(404);
            expect(response.body).toEqual({ error: "Cover not found" });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("serves a locally cached cover", async () => {
            const coverBytes = Buffer.from("cached-cover-bytes");
            writeCover(
                path.join(
                    mockMusicPath,
                    "cover-cache",
                    "audiobooks",
                    "book-1.jpg",
                ),
                coverBytes,
            );

            const response = await request(buildApp())
                .get("/api/audiobooks/book-1/cover")
                .set("x-test-user", "yes");

            expect(response.status).toBe(200);
            expect(response.body).toEqual(coverBytes);
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });

    it("cancels an oversized streamed remote cover", async () => {
        const cancel = jest.fn();
        const oneMiBChunk = new Uint8Array(1024 * 1024);
        const chunks = Array.from({ length: 64 }, () => oneMiBChunk);
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                const chunk = chunks.shift();
                if (chunk) {
                    controller.enqueue(chunk);
                } else {
                    controller.close();
                }
            },
            cancel,
        });
        mockPrisma.audiobook.findUnique.mockResolvedValue({
            localCoverPath: null,
            coverUrl: "items/book-1/cover",
        });
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "https://audiobooks.example",
            audiobookshelfApiKey: "abs-key",
        });
        fetchMock.mockResolvedValue(new Response(body, { status: 200 }));

        const response = await request(buildApp())
            .get("/api/audiobooks/book-1/cover")
            .set("x-test-user", "yes");

        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "Cover not found" });
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(chunks.length).toBeGreaterThan(0);
    });
});
