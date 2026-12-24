import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const mockGetListeningStatistics = jest.fn();

jest.mock("../../services/songSave/songSaveTrigger", () => ({
    saveFinishedPlayIsolated: jest.fn(),
}));
jest.mock("../../services/playbackAvailability", () => ({}));
jest.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, res: Response, next: NextFunction) => {
        const id = req.header("x-test-user");
        if (!id) return res.status(401).json({ error: "Not authenticated" });
        req.user = { id, username: id, role: "user" };
        return next();
    },
}));
jest.mock("../../utils/db", () => ({ prisma: {} }));
jest.mock("../../services/scrobbleForwarder", () => ({}));
jest.mock("../../services/trackMappingService", () => ({
    trackMappingService: {},
}));
jest.mock("../../services/remoteTrackMetadataResolver", () => ({}));
jest.mock("../../services/listeningStatistics", () => ({
    getListeningStatistics: (...args: unknown[]) =>
        mockGetListeningStatistics(...args),
}));

import { parsePlayStatisticsRequest } from "../playStatisticsRequest";
import router from "../plays";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/plays", router);
const get = (query: string, user = "alice") =>
    request(app).get(`/api/plays/statistics?${query}`).set("x-test-user", user);

describe("GET /api/plays/statistics", () => {
    beforeEach(() => mockGetListeningStatistics.mockReset());

    it("requires a signed-in user", async () => {
        const res = await request(app).get(
            "/api/plays/statistics?period=30d&timezone=UTC",
        );
        expect(res.status).toBe(401);
        expect(mockGetListeningStatistics).not.toHaveBeenCalled();
    });

    it("computes statistics for the signed-in user only", async () => {
        mockGetListeningStatistics.mockResolvedValue({ totals: { plays: 3 } });
        const res = await get(
            "period=year&year=2025&timezone=Asia/Calcutta&userId=bob",
        );
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ totals: { plays: 3 } });
        expect(res.header["cache-control"]).toBe("private, no-store");
        expect(mockGetListeningStatistics).toHaveBeenCalledWith(
            "alice",
            { period: "year", year: 2025, timezone: "Asia/Kolkata" },
            expect.any(Date),
        );
    });

    it("rejects an invalid query before any work", async () => {
        const res = await get("period=30d&timezone=Mars/Olympus");
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Invalid timezone" });
        expect(mockGetListeningStatistics).not.toHaveBeenCalled();
    });

    it("reports a statement timeout as 503 and other failures as 500", async () => {
        mockGetListeningStatistics.mockRejectedValueOnce({ code: "57014" });
        const timeout = await get("period=all&timezone=UTC");
        expect(timeout.status).toBe(503);

        mockGetListeningStatistics.mockRejectedValueOnce(new Error("secret"));
        const failure = await get("period=all&timezone=UTC");
        expect(failure.status).toBe(500);
        expect(failure.body).toEqual({ error: "Failed to get statistics" });
    });
});

describe("parsePlayStatisticsRequest", () => {
    // Already 2027 in Auckland, still 2026 in UTC.
    const now = new Date("2026-12-31T12:00:00.000Z");
    const parse = (query: Record<string, unknown>) =>
        parsePlayStatisticsRequest(query, now);

    it.each([
        { period: "30d", timezone: "UTC" },
        { period: "all", timezone: "UTC" },
        { period: "year", year: "1970", timezone: "UTC" },
        { period: "year", year: "2026", timezone: "UTC" },
        { period: "year", year: "2027", timezone: "Pacific/Auckland" },
    ])("accepts %j", (query) => {
        expect(parse(query)).toMatchObject({ ok: true });
    });

    it.each([
        {},
        { period: "7d", timezone: "UTC" },
        { period: "30d" },
        { period: "30d", timezone: "+05:30" },
        { period: "30d", timezone: ["UTC", "UTC"] },
        { period: "30d", timezone: "A".repeat(65) },
        { period: "30d", year: "2025", timezone: "UTC" },
        { period: "year", timezone: "UTC" },
        { period: "year", year: "1969", timezone: "UTC" },
        { period: "year", year: "2027", timezone: "UTC" },
        { period: "year", year: "20.5", timezone: "UTC" },
        { period: "year", year: "", timezone: "UTC" },
    ])("rejects %j", (query) => {
        expect(parse(query)).toMatchObject({ ok: false });
    });
});
