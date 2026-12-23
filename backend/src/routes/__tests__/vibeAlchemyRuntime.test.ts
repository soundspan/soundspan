import { Request, Response } from "express";

jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: Request, _res: Response, next: () => void) => next(),
    requireAdmin: (_req: Request, _res: Response, next: () => void) => next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn().mockReturnThis(),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../../utils/db", () => ({ prisma: { $queryRaw: jest.fn() } }));
jest.mock("../../utils/redis", () => ({ redisClient: {} }));
jest.mock("../../utils/annQuery", () => ({ runAnnQuery: jest.fn() }));

jest.mock("../../services/hybridSimilarity", () => ({
    findSimilarTracks: jest.fn(),
}));

jest.mock("../../services/umapProjection", () => ({
    computeMapProjection: jest.fn(),
}));

jest.mock("../../services/embeddingSpaces", () => ({
    getActiveSpace: jest.fn(),
}));

jest.mock("../../services/vibeVocabulary", () => ({
    loadVocabulary: jest.fn(),
}));

jest.mock("../../services/textEmbedding", () => ({
    resolveTextEmbedding: jest.fn(),
    TextEmbeddingBadGatewayError: class extends Error {},
    TextEmbeddingProviderError: class extends Error {},
    TextEmbeddingTimeoutError: class extends Error {},
    TextEmbeddingUnavailableError: class extends Error {},
}));

import router from "../vibe";
import { getActiveSpace } from "../../services/embeddingSpaces";
import { runAnnQuery } from "../../utils/annQuery";
import { prisma } from "../../utils/db";

const mockQueryRaw = prisma.$queryRaw as jest.Mock;
const mockRunAnnQuery = runAnnQuery as jest.Mock;
const mockGetActiveSpace = getActiveSpace as jest.Mock;

interface TestResponse {
    statusCode: number;
    body: Record<string, any>;
    status: (code: number) => TestResponse;
    json: (payload: Record<string, any>) => TestResponse;
}

function createRes(): TestResponse {
    const res: TestResponse = {
        statusCode: 200,
        body: {},
        status: (code) => {
            res.statusCode = code;
            return res;
        },
        json: (payload) => {
            res.body = payload;
            return res;
        },
    };
    return res;
}

function alchemyHandler() {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === "/alchemy" && entry.route?.methods?.post,
    );
    if (!layer) throw new Error("Route not found: /alchemy");
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

async function postAlchemy(body: unknown): Promise<TestResponse> {
    const res = createRes();
    await alchemyHandler()({ body, user: { id: "user-1" } }, res);
    return res;
}

const EMBEDDINGS: Record<string, string> = {
    a: "[1,0,0]",
    b: "[0,1,0]",
    c: "[0,0,1]",
    "minus-a": "[-1,0,0]",
};

/** Answer an embedding read for the ids it binds, in reverse request order. */
function answerEmbeddingRead(_sql: unknown, ...values: unknown[]) {
    const last = values[values.length - 1];
    const ids = (Array.isArray(last) ? last : [last]) as string[];
    return Promise.resolve(
        [...new Set(ids)]
            .filter((id) => id in EMBEDDINGS)
            .reverse()
            .map((id) => ({ trackId: id, embedding: EMBEDDINGS[id] })),
    );
}

/** Inputs bound to the one nearest-neighbour query the route issued. */
function annInput() {
    expect(mockRunAnnQuery).toHaveBeenCalledTimes(1);
    const values = mockRunAnnQuery.mock.calls[0][0].values as unknown[];
    return {
        vector: JSON.parse(values[0] as string) as number[],
        spaceId: values[3],
        excludedIds: values[4],
        limit: values[values.length - 1],
    };
}

const NEAREST_ROW = {
    id: "result-1",
    title: "Match",
    distance: 0.2,
    albumId: "al-1",
    albumTitle: "Album",
    albumCoverUrl: null,
    artistId: "ar-1",
    artistName: "Artist",
    energy: 0.5,
    valence: null,
    danceability: null,
    arousal: null,
};

beforeEach(() => {
    jest.resetAllMocks();
    mockGetActiveSpace.mockResolvedValue({ id: "space-active" });
    mockQueryRaw.mockImplementation(answerEmbeddingRead);
    mockRunAnnQuery.mockResolvedValue([NEAREST_ROW]);
});

describe("alchemy without directions", () => {
    it("blends equally by default and returns the documented body", async () => {
        const res = await postAlchemy({ trackIds: ["a", "b"] });

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            ingredients: ["a", "b"],
            weights: [1, 1],
            tracks: [
                {
                    id: "result-1",
                    title: "Match",
                    distance: 0.2,
                    similarity: 0.9,
                    loudnessLufs: null,
                    truePeakDb: null,
                    album: {
                        id: "al-1",
                        title: "Album",
                        coverUrl: null,
                        albumLoudnessLufs: null,
                        albumTruePeakDb: null,
                    },
                    artist: { id: "ar-1", name: "Artist" },
                    audioFeatures: {
                        energy: 0.5,
                        valence: null,
                        danceability: null,
                        arousal: null,
                    },
                },
            ],
        });
        expect(annInput()).toEqual({
            vector: [0.5, 0.5, 0],
            spaceId: "space-active",
            excludedIds: ["a", "b"],
            limit: 20,
        });
    });

    it("floors a negative weight at zero instead of steering away", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "b"],
            weights: [1, -2],
        });

        expect(res.statusCode).toBe(200);
        expect(res.body.weights).toEqual([1, 0]);
        expect(annInput()).toMatchObject({
            vector: [1, 0, 0],
            excludedIds: ["a", "b"],
        });
    });

    it.each([
        ["a short array", [5]],
        ["a non-array", "heavy"],
    ])("falls back to equal weights for %s", async (_name, weights) => {
        const res = await postAlchemy({ trackIds: ["a", "b"], weights });

        expect(res.statusCode).toBe(200);
        expect(res.body.weights).toEqual([1, 1]);
        expect(annInput().vector).toEqual([0.5, 0.5, 0]);
    });

    it("tolerates duplicate ids and counts each occurrence", async () => {
        const res = await postAlchemy({ trackIds: ["a", "a", "b"] });

        expect(res.statusCode).toBe(200);
        expect(res.body.ingredients).toEqual(["a", "a", "b"]);
        const { vector } = annInput();
        expect(vector[0]).toBeCloseTo(2 / 3, 12);
        expect(vector[1]).toBeCloseTo(1 / 3, 12);
        expect(vector[2]).toBe(0);
    });

    it.each([
        [undefined, 20],
        [0, 20],
        [-5, 1],
        [7, 7],
        [500, 100],
        ["12", 12],
        [7.9, 7],
        ["many", 20],
        [{}, 20],
        [{ toString: null }, 20],
    ])("bounds limit %p to %p", async (limit, expected) => {
        await postAlchemy({ trackIds: ["a", "b"], limit });

        expect(annInput().limit).toBe(expected);
    });

    it.each([
        [{ trackIds: "a,b" }, "At least 2 track IDs are required for alchemy"],
        [{ trackIds: ["a"] }, "At least 2 track IDs are required for alchemy"],
        [
            { trackIds: Array(11).fill("a") },
            "Maximum 10 ingredient tracks allowed",
        ],
        [
            { trackIds: ["a", "b"], weights: [0, -1] },
            "weights must sum to a positive value",
        ],
        [
            { trackIds: ["a", "b"], weights: ["heavy", 1] },
            "weights must sum to a positive value",
        ],
    ])("rejects %j", async (body, error) => {
        const res = await postAlchemy(body);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error });
        expect(mockRunAnnQuery).not.toHaveBeenCalled();
    });

    it.each([
        [
            "weight",
            { trackIds: ["a", "gone"], weights: [1, { toString: null }] },
            "weights must contain values that can be read as numbers",
        ],
        [
            "track ID",
            { trackIds: ["a", { toString: null }] },
            "trackIds must contain values that can be read as text",
        ],
    ])(
        "answers 400 for a %s that cannot be coerced",
        async (_name, body, error) => {
            const res = await postAlchemy(body);

            expect(res.statusCode).toBe(400);
            expect(res.body).toEqual({ error });
            expect(mockQueryRaw).not.toHaveBeenCalled();
        },
    );

    it("ignores an unreadable weight in an array of the wrong length", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "b"],
            weights: [{ toString: null }],
        });

        expect(res.statusCode).toBe(200);
        expect(res.body.weights).toEqual([1, 1]);
    });

    it("answers 422 when the tracks cancel to a zero vector", async () => {
        const res = await postAlchemy({ trackIds: ["a", "minus-a"] });

        expect(res.statusCode).toBe(422);
        expect(res.body).toEqual({
            error: 'The "more" tracks cancel each other out. Change their weights or remove one.',
        });
        expect(mockRunAnnQuery).not.toHaveBeenCalled();
    });

    it("reports a missing embedding before it checks the weights", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "gone", "lost"],
            weights: [0, 0, 0],
        });

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({
            error: "Track gone has no embedding",
            missingTrackIds: ["gone", "lost"],
        });
        expect(mockRunAnnQuery).not.toHaveBeenCalled();
    });

    it("returns a static 500 when the nearest-neighbour query fails", async () => {
        mockRunAnnQuery.mockRejectedValue(new Error("relation missing"));

        const res = await postAlchemy({ trackIds: ["a", "b"] });

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to compute alchemy blend" });
    });
});

describe("alchemy with directions", () => {
    const REPEATED = "Each track can appear only once";
    const LENGTH = "directions must have one entry for each track ID";
    const VALUES = 'directions must contain only "more" or "less"';
    const IDS = "trackIds must contain non-empty strings";
    const WEIGHT_COUNT =
        "weights must be an array with one entry for each track ID";
    const WEIGHT_VALUES = "weights must contain only numbers from 0 to 100";
    const NO_MORE = 'At least one "more" track needs a weight above 0';

    it("steers away from the less track and echoes the directions", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "b"],
            directions: ["more", "less"],
            weights: [1, 1],
            limit: 5,
        });

        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({
            ingredients: ["a", "b"],
            weights: [1, 1],
            directions: ["more", "less"],
            tracks: [{ id: "result-1" }],
        });
        const input = annInput();
        expect(input.vector[0]).toBeGreaterThan(0);
        expect(input.vector[1]).toBeLessThan(0);
        expect(input).toMatchObject({ excludedIds: ["a", "b"], limit: 5 });
    });

    it("matches each embedding to its own track, weight and direction", async () => {
        await postAlchemy({
            trackIds: ["a", "b", "c"],
            directions: ["less", "more", "more"],
            weights: [1, 3, 1],
        });

        const { vector } = annInput();
        expect(vector[0]).toBeLessThan(0);
        expect(vector[1]).toBeCloseTo(3 * vector[2], 12);
    });

    it("uses the positive-only vector but still excludes a zero-weight less track", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "b", "c"],
            directions: ["more", "more", "less"],
            weights: [1, 1, 0],
        });

        expect(res.body.directions).toEqual(["more", "more", "less"]);
        expect(annInput()).toMatchObject({
            vector: [0.5, 0.5, 0],
            excludedIds: ["a", "b", "c"],
        });
    });

    it("keeps one embedding space when the active space changes mid-request", async () => {
        mockGetActiveSpace
            .mockResolvedValueOnce({ id: "space-first" })
            .mockResolvedValue({ id: "space-second" });

        await postAlchemy({
            trackIds: ["a", "b"],
            directions: ["more", "less"],
        });

        expect(mockQueryRaw).toHaveBeenCalledTimes(1);
        expect(mockQueryRaw.mock.calls[0]).toContain("space-first");
        expect(annInput().spaceId).toBe("space-first");
    });

    it.each([
        [
            "null directions",
            { directions: null },
            "directions must be an array",
        ],
        ["too few directions", { directions: ["more"] }, LENGTH],
        ["an unknown direction", { directions: ["more", "away"] }, VALUES],
        ["a non-string id", { trackIds: ["a", 7] }, IDS],
        ["an empty id", { trackIds: ["a", ""] }, IDS],
        [
            "the same track twice",
            { trackIds: ["a", "a"], directions: ["more", "more"] },
            REPEATED,
        ],
        [
            "one track in both directions",
            { trackIds: ["a", "a"] },
            'A track cannot be both "more" and "less"',
        ],
        [
            "one track",
            { trackIds: ["a"], directions: ["more"] },
            "At least 2 track IDs are required for alchemy",
        ],
        [
            "eleven tracks across both directions",
            {
                trackIds: Array.from({ length: 11 }, (_, i) => `t${i}`),
                directions: Array.from({ length: 11 }, (_, i) =>
                    i % 2 ? "less" : "more",
                ),
            },
            "Maximum 10 ingredient tracks allowed",
        ],
        ["a short weights array", { weights: [1] }, WEIGHT_COUNT],
        ["weights that are not an array", { weights: "1,1" }, WEIGHT_COUNT],
        ["a negative weight", { weights: [1, -1] }, WEIGHT_VALUES],
        ["a non-numeric weight", { weights: [1, "2"] }, WEIGHT_VALUES],
        [
            "an infinite weight",
            { weights: [1, Number.POSITIVE_INFINITY] },
            WEIGHT_VALUES,
        ],
        ["a weight above 100", { weights: [1, 100.1] }, WEIGHT_VALUES],
        ["only less tracks", { directions: ["less", "less"] }, NO_MORE],
        ["a more track without weight", { weights: [0, 1] }, NO_MORE],
    ])("rejects %s before any read", async (_name, overrides, error) => {
        const res = await postAlchemy({
            trackIds: ["a", "b"],
            directions: ["more", "less"],
            ...overrides,
        });

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error });
        expect(mockQueryRaw).not.toHaveBeenCalled();
        expect(mockRunAnnQuery).not.toHaveBeenCalled();
    });

    it("accepts weights at both ends of the range", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "b"],
            directions: ["more", "less"],
            weights: [100, 0],
        });

        expect(res.statusCode).toBe(200);
        expect(res.body.weights).toEqual([100, 0]);
    });

    it("lists every track without an embedding", async () => {
        const res = await postAlchemy({
            trackIds: ["a", "gone", "lost"],
            directions: ["more", "less", "less"],
            weights: [1, 1, 0],
        });

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({
            error: "Track gone has no embedding",
            missingTrackIds: ["gone", "lost"],
        });
    });

    it.each([
        ["more", ["a", "minus-a", "b"], ["more", "more", "less"]],
        ["less", ["b", "a", "minus-a"], ["more", "less", "less"]],
    ])(
        "answers 422 when the %s tracks cancel out",
        async (group, trackIds, directions) => {
            const res = await postAlchemy({ trackIds, directions });

            expect(res.statusCode).toBe(422);
            expect(res.body).toEqual({
                error: `The "${group}" tracks cancel each other out. Change their weights or remove one.`,
            });
            expect(mockRunAnnQuery).not.toHaveBeenCalled();
        },
    );

    it("answers 422 when the embeddings do not have the same length", async () => {
        mockQueryRaw.mockResolvedValue([
            { trackId: "a", embedding: "[1,0,0]" },
            { trackId: "b", embedding: "[0,1]" },
        ]);

        const res = await postAlchemy({
            trackIds: ["a", "b"],
            directions: ["more", "less"],
        });

        expect(res.statusCode).toBe(422);
        expect(res.body.error).toMatch(/cannot be combined/);
        expect(mockRunAnnQuery).not.toHaveBeenCalled();
    });
});
