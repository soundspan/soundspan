import express from "express";
import request from "supertest";

const preferences = {
    getListeningPreferences: jest.fn(),
    saveListeningPreferences: jest.fn(),
    skipListeningPreferences: jest.fn(),
    resetListeningPreferences: jest.fn(),
};
class MockUnavailableChoicesError extends Error {
    constructor(readonly rejected: Record<string, string[]>) {
        super("unavailable");
    }
}
const listArtistChoices = jest.fn();
const listGenreChoices = jest.fn();
const previewTasteTracks = jest.fn();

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
jest.mock("../../services/listenerTaste/listeningPreferences", () => ({
    ...preferences,
    UnavailableChoicesError: MockUnavailableChoicesError,
}));
jest.mock("../../services/listenerTaste/tastePickers", () => ({
    listArtistChoices,
    listGenreChoices,
}));
jest.mock("../../services/listenerTaste/tastePreview", () => ({
    previewTasteTracks,
}));

import router from "../listeningPreferences";

const app = express();
app.use(express.json());
app.use("/prefs", router);

const artists = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ artistId: `a${index}` }));
const genres = (count: number) =>
    Array.from({ length: count }, (_, index) => `g${index}`);
const put = (body: object, listener = "alice") =>
    request(app).put("/prefs").set("x-listener", listener).send(body);
const get = (path: string) =>
    request(app).get(`/prefs${path}`).set("x-listener", "alice");

beforeEach(() => {
    jest.resetAllMocks();
    const empty = { items: [], nextCursor: null };
    listArtistChoices.mockResolvedValue(empty);
    listGenreChoices.mockResolvedValue(empty);
});

describe("choice validation", () => {
    it.each([
        ["no choice", { artists: [], genres: [] }, "at least one"],
        ["21 artists", { artists: artists(21) }, "at most 20 artists"],
        ["21 genres", { genres: genres(21) }, "at most 20 genres"],
        ["a blank genre", { genres: ["  "] }, "Invalid request body"],
        ["a NUL byte", { genres: ["a\0b"] }, "Invalid request body"],
        ["an unknown field", { genres: ["a"], userId: "bob" }, "Invalid"],
        [
            "two artist references",
            { artists: [{ artistId: "a", preferenceId: "b" }] },
            "Invalid request body",
        ],
    ])("rejects %s for save and preview", async (_name, body, message) => {
        const preview = await request(app)
            .post("/prefs/preview")
            .set("x-listener", "alice")
            .send(body);
        for (const reply of [await put(body), preview]) {
            expect(reply.status).toBe(400);
            expect(reply.body.error).toContain(message);
        }
        expect(preferences.saveListeningPreferences).not.toHaveBeenCalled();
        expect(previewTasteTracks).not.toHaveBeenCalled();
    });

    it("accepts either category alone, up to its limit", async () => {
        preferences.saveListeningPreferences.mockResolvedValue({});
        expect((await put({ artists: artists(20) })).status).toBe(200);
        expect((await put({ genres: genres(20) })).status).toBe(200);
    });
});

describe("listener scope", () => {
    it("requires a listener and uses only the authenticated one", async () => {
        expect((await request(app).get("/prefs")).status).toBe(401);
        preferences.saveListeningPreferences.mockImplementation(
            async (userId: string) => ({ savedFor: userId }),
        );
        const alice = await put({ genres: ["rock"] });
        const bob = await put({ genres: ["rock"] }, "bob");
        expect([alice.body.savedFor, bob.body.savedFor]).toEqual([
            "alice",
            "bob",
        ]);
    });
});

describe("preview", () => {
    it("passes saved-artist references with the authenticated listener", async () => {
        previewTasteTracks.mockResolvedValue([]);
        const body = { artists: [{ preferenceId: "row" }], genres: [] };
        const reply = await request(app)
            .post("/prefs/preview")
            .set("x-listener", "alice")
            .send(body);
        expect(reply.body).toEqual({ tracks: [] });
        expect(previewTasteTracks).toHaveBeenCalledWith("alice", body);
    });
});

describe("save failures", () => {
    it("names the choices that left the library", async () => {
        const rejected = { artistIds: ["a"], preferenceIds: [], genres: [] };
        preferences.saveListeningPreferences.mockRejectedValue(
            new MockUnavailableChoicesError(rejected),
        );
        const reply = await put({ artists: [{ artistId: "a" }] });
        expect(reply.status).toBe(409);
        expect(reply.body).toMatchObject({
            code: "CHOICES_UNAVAILABLE",
            ...rejected,
        });
    });
});

describe("picker queries", () => {
    it.each([
        ["/artists?limit=51"],
        ["/artists?limit=0"],
        ["/genres?limit=ten"],
        ["/artists?q=%00"],
        ["/artists?cursor=not-a-cursor"],
        [`/genres?q=${"x".repeat(101)}`],
    ])("rejects %s", async (path) => {
        expect((await get(path)).status).toBe(400);
    });

    it("round-trips the page position and keeps the two cursors apart", async () => {
        const nextCursor = { local: true, name: "Björk", id: "a1" };
        listArtistChoices.mockResolvedValueOnce({ items: [], nextCursor });
        const first = await get("/artists?q=b&limit=1");
        const token = first.body.nextCursor;
        expect((await get(`/artists?q=b&cursor=${token}`)).status).toBe(200);
        expect(listArtistChoices).toHaveBeenLastCalledWith({
            q: "b",
            limit: 30,
            cursor: nextCursor,
        });
        expect((await get(`/genres?cursor=${token}`)).status).toBe(400);
    });
});
