import express from "express";
import request from "supertest";

const nextStationTracks = jest.fn();
const loadStationTuning = jest.fn();
const saveStationTuning = jest.fn();

jest.mock("../../middleware/auth", () => ({
    requireAuth: (
        req: express.Request,
        res: express.Response,
        next: express.NextFunction,
    ) => {
        const id = req.get("x-listener");
        if (!id) return res.status(401).json({ error: "Not authenticated" });
        Object.assign(req, { user: { id } });
        next();
    },
}));
class MockUnavailableError extends Error {}
jest.mock("../../services/personalStation/personalStation", () => ({
    nextStationTracks,
    StationSourcesUnavailableError: MockUnavailableError,
}));
jest.mock("../../services/personalStation/stationSettings", () => ({
    loadStationTuning,
    saveStationTuning,
}));

import router from "../station";

const app = express();
app.use(express.json());
app.use("/station", router);

const NEXT = "/station/personal/next";
const SETTINGS = "/station/personal/settings";
const postNext = (body: object, listener = "alice") =>
    request(app).post(NEXT).set("x-listener", listener).send(body);
const putSettings = (body: object, listener = "alice") =>
    request(app).put(SETTINGS).set("x-listener", listener).send(body);
const repeat = <T>(count: number, value: T) =>
    Array.from({ length: count }, () => value);

describe("next batch", () => {
    it.each([
        ["no limit", {}],
        ["a limit of 0", { limit: 0 }],
        ["a limit of 26", { limit: 26 }],
        ["a fractional limit", { limit: 1.5 }],
        [
            "201 recent tracks",
            {
                limit: 5,
                recentTracks: repeat(201, { source: "library", id: "a" }),
            },
        ],
        ["51 recent artists", { limit: 5, recentArtists: repeat(51, "a") }],
        [
            "an unknown source",
            { limit: 5, recentTracks: [{ source: "spotify", id: "a" }] },
        ],
        [
            "a TIDAL id that no row can have",
            { limit: 5, recentTracks: [{ source: "tidal", id: "2147483648" }] },
        ],
        [
            "a NUL byte",
            { limit: 5, recentTracks: [{ source: "library", id: "a\0" }] },
        ],
    ])("rejects %s", async (_name, body) => {
        expect((await postNext(body)).status).toBe(400);
        expect(nextStationTracks).not.toHaveBeenCalled();
    });

    it("serves the authenticated listener and ignores a listener in the body", async () => {
        const batch = { tracks: [], relaxation: "strict", exhausted: true };
        nextStationTracks.mockResolvedValue(batch);
        const recentTracks = [
            { source: "library", id: "track" },
            { source: "tidal", id: "42" },
            { source: "youtube", id: "video" },
        ];
        const reply = await postNext(
            { limit: 25, recentTracks, recentArtists: ["A"], userId: "alice" },
            "bob",
        );
        expect(reply.body).toEqual(batch);
        expect(nextStationTracks).toHaveBeenCalledWith("bob", {
            limit: 25,
            recentTracks,
            recentArtists: ["A"],
        });
    });

    it("asks for another try when sources failed", async () => {
        nextStationTracks.mockRejectedValue(new MockUnavailableError());
        const reply = await postNext({ limit: 1 });
        expect(reply.status).toBe(503);
        expect(reply.get("Retry-After")).toBe("5");
        expect(reply.body.code).toBe("STATION_SOURCES_UNAVAILABLE");
    });

    it("needs only a limit", async () => {
        nextStationTracks.mockResolvedValue({});
        expect((await postNext({ limit: 1 })).status).toBe(200);
        expect(nextStationTracks).toHaveBeenCalledWith("alice", {
            limit: 1,
            recentTracks: [],
            recentArtists: [],
        });
    });
});

describe("tuning", () => {
    const tuning = { familiarity: 80, energy: null, sources: "ALL" };

    it.each([
        ["a missing field", { familiarity: 50, energy: null }],
        ["familiarity above 100", { ...tuning, familiarity: 101 }],
        ["energy below 0", { ...tuning, energy: -1 }],
        ["an unknown source mode", { ...tuning, sources: "PEERS" }],
    ])("rejects %s", async (_name, body) => {
        expect((await putSettings(body)).status).toBe(400);
        expect(saveStationTuning).not.toHaveBeenCalled();
    });

    it("saves and reads per listener", async () => {
        saveStationTuning.mockImplementation(async (_id, value) => value);
        loadStationTuning.mockImplementation(async (id) => ({ of: id }));
        expect((await putSettings(tuning, "bob")).body).toEqual(tuning);
        expect(saveStationTuning).toHaveBeenCalledWith("bob", tuning);
        const read = await request(app).get(SETTINGS).set("x-listener", "bob");
        expect(read.body).toEqual({ of: "bob" });
    });

    it("requires a signed-in listener", async () => {
        expect((await request(app).get(SETTINGS)).status).toBe(401);
        expect((await request(app).post(NEXT)).status).toBe(401);
    });
});
