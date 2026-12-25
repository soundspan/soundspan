import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const mockSearchCatalog = jest.fn();
const mockFindArtists = jest.fn();
const mockYouTubeEnabled = jest.fn();
const mockYouTubeLimiter = jest.fn(
    (_req: Request, _res: Response, next: NextFunction) => next(),
);

jest.mock("../../services/catalogSearch/catalogSearch", () => ({
    searchCatalog: mockSearchCatalog,
}));
jest.mock("../../services/youtubeMusicCredentials", () => ({
    isYtMusicEnabled: mockYouTubeEnabled,
}));
jest.mock("../../utils/db", () => ({
    prisma: { artist: { findMany: mockFindArtists } },
}));
jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, _res: Response, next: NextFunction) => {
        req.user = { id: "user-1", username: "tester", role: "user" };
        next();
    },
}));
jest.mock("../../middleware/rateLimiter", () => ({
    catalogSearchLimiter: (_req: Request, _res: Response, next: NextFunction) =>
        next(),
    ytMusicSearchLimiter: mockYouTubeLimiter,
}));

import { BudgetExpiredError } from "../../utils/withTimeout";
import router from "../searchCatalog";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/search", router);

beforeEach(() => {
    jest.clearAllMocks();
    mockFindArtists.mockResolvedValue([]);
    mockYouTubeEnabled.mockResolvedValue(true);
});

describe("GET /api/search/catalog/:provider", () => {
    it("counts only YouTube Music searches against its own limit", async () => {
        mockSearchCatalog.mockResolvedValue({ items: [], hasMore: false });
        const search = (path: string) =>
            request(app)
                .get(`/api/search/catalog/${path}`)
                .query({ q: "song" });

        await search("deezer");
        await search("youtube?type=artists");
        await search("youtube?type=albums");
        mockYouTubeEnabled.mockResolvedValueOnce(false);
        await search("youtube");
        expect(mockYouTubeLimiter).not.toHaveBeenCalled();
        await search("youtube");
        expect(mockYouTubeLimiter).toHaveBeenCalledTimes(1);
        mockYouTubeEnabled.mockRejectedValueOnce(new Error("down"));
        await search("youtube");
        expect(mockYouTubeLimiter).toHaveBeenCalledTimes(2);
    });

    it("returns a page of songs for the listener", async () => {
        mockSearchCatalog.mockResolvedValueOnce({
            items: [{ provider: "deezer", id: "deezer:1" }],
            hasMore: true,
        });

        const res = await request(app)
            .get("/api/search/catalog/deezer")
            .query({ q: " song ", page: "2" });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            provider: "deezer",
            available: true,
            items: [{ provider: "deezer", id: "deezer:1" }],
            hasMore: true,
            alias: null,
        });
        expect(mockSearchCatalog).toHaveBeenCalledWith({
            provider: "deezer",
            type: "songs",
            query: "song",
            page: 2,
            userId: "user-1",
        });
    });

    it("reports a provider that the listener cannot use", async () => {
        mockSearchCatalog.mockResolvedValueOnce(null);

        const res = await request(app)
            .get("/api/search/catalog/tidal")
            .query({ q: "song" });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ available: false, items: [] });
    });

    it("leaves out artists that the library already has", async () => {
        mockSearchCatalog.mockResolvedValueOnce({
            items: [{ name: "Owned" }, { name: "Found" }],
            hasMore: false,
        });
        mockFindArtists.mockResolvedValueOnce([{ name: "OWNED" }]);

        const res = await request(app)
            .get("/api/search/catalog/deezer")
            .query({ q: "song", type: "artists" });

        expect(res.body.items).toEqual([{ name: "Found" }]);
    });

    it.each([
        ["an unknown provider", "spotify", { q: "song" }],
        ["an empty search", "deezer", { q: "  " }],
        ["a page past the end", "deezer", { q: "song", page: "7" }],
        ["an unknown type", "deezer", { q: "song", type: "videos" }],
        ["repeated text", "deezer", { q: ["one", "two"] }],
    ])("rejects %s", async (_case, provider, query) => {
        const res = await request(app)
            .get(`/api/search/catalog/${provider}`)
            .query(query);

        expect(res.status).toBe(400);
        expect(mockSearchCatalog).not.toHaveBeenCalled();
    });

    it.each([
        [new BudgetExpiredError("late"), "took too long"],
        [new Error("secret upstream text"), "could not be searched"],
    ])("answers 503 without upstream details", async (error, message) => {
        mockSearchCatalog.mockRejectedValueOnce(error);

        const res = await request(app)
            .get("/api/search/catalog/deezer")
            .query({ q: "song" });

        expect(res.status).toBe(503);
        expect(res.body.error).toContain(message);
        expect(JSON.stringify(res.body)).not.toContain("secret");
    });
});
