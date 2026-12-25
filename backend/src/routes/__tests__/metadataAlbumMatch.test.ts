import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const mockMatch = jest.fn();

jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: Request, _res: Response, next: NextFunction) => next(),
}));
jest.mock("../../services/externalAlbumMatch", () => ({
    matchExternalAlbum: mockMatch,
}));
jest.mock("../../services/trackAlbumResolution", () => ({}));

import router from "../metadata";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/metadata", router);
const read = (query: Record<string, string>) =>
    request(app).get("/api/metadata/album-match").query(query);

beforeEach(() => jest.clearAllMocks());

describe("GET /api/metadata/album-match", () => {
    it("returns the release group", async () => {
        mockMatch.mockResolvedValueOnce({ rgMbid: "rg", inLibrary: false });

        const res = await read({ artist: " Björk ", title: "Debut" });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ rgMbid: "rg", inLibrary: false });
        expect(mockMatch).toHaveBeenCalledWith({
            artist: "Björk",
            title: "Debut",
        });
    });

    it("answers 404 without a certain match", async () => {
        mockMatch.mockResolvedValueOnce(null);

        const res = await read({ artist: "Björk", title: "Debut" });

        expect(res.status).toBe(404);
    });

    it("answers 503 without upstream details when MusicBrainz fails", async () => {
        mockMatch.mockRejectedValueOnce(new Error("secret text"));

        const res = await read({ artist: "Björk", title: "Debut" });

        expect(res.status).toBe(503);
        expect(JSON.stringify(res.body)).not.toContain("secret");
    });

    it.each([
        { artist: "Björk" },
        { artist: "", title: "Debut" },
        { artist: "Björk", title: "Debut", kind: "tape" },
    ])("rejects an incomplete query %p", async (query) => {
        const res = await read(query as Record<string, string>);

        expect(res.status).toBe(400);
        expect(mockMatch).not.toHaveBeenCalled();
    });
});
