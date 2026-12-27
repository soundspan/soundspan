import { Request, Response } from "express";
import { invalidateTextEmbeddingProviderSpaceCache } from "../../services/textEmbedding";

let mockVibeProviderUrl: string | undefined;
const mockProviderEmbedText = jest.fn();
const mockFetchProviderSpace = jest.fn();
const mockFindRegisteredProviderSpace = jest.fn();

jest.mock("../../config", () => ({
    config: {
        get vibeProviderUrl() {
            return mockVibeProviderUrl;
        },
    },
}));

jest.mock("../../services/vibeProvider", () => {
    class VibeProviderError extends Error {
        constructor(public readonly code: string) {
            super(code);
        }
    }
    class VibeProviderSpaceMismatchError extends VibeProviderError {
        constructor() {
            super("space_mismatch");
        }
    }
    return {
        embedText: (...args: unknown[]) => mockProviderEmbedText(...args),
        fetchProviderSpace: (...args: unknown[]) =>
            mockFetchProviderSpace(...args),
        assertProviderMatchesActiveSpace: jest.fn(
            (
                provider: {
                    family: string;
                    checkpointHash: string;
                    dim: number;
                },
                active: { family: string; checkpointHash: string; dim: number },
            ) => {
                if (
                    provider.family !== active.family ||
                    provider.checkpointHash !== active.checkpointHash ||
                    provider.dim !== active.dim
                ) {
                    throw new VibeProviderSpaceMismatchError();
                }
            },
        ),
        VibeProviderError,
        VibeProviderTimeoutError: class VibeProviderTimeoutError extends VibeProviderError {
            constructor() {
                super("timeout");
            }
        },
        VibeProviderUnavailableError: class VibeProviderUnavailableError extends VibeProviderError {
            constructor() {
                super("unreachable");
            }
        },
        VibeProviderAuthError: class VibeProviderAuthError extends VibeProviderError {
            constructor() {
                super("auth");
            }
        },
        VibeProviderContractError: class VibeProviderContractError extends VibeProviderError {
            constructor() {
                super("contract");
            }
        },
        VibeProviderServerError: class VibeProviderServerError extends VibeProviderError {
            readonly status = 503;
            constructor() {
                super("provider_5xx");
            }
        },
        VibeProviderSpaceMismatchError,
    };
});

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

jest.mock("../../utils/db", () => ({
    prisma: {
        track: {
            count: jest.fn(),
            findUnique: jest.fn(),
        },
        likedTrack: {
            findMany: jest.fn(),
        },
        trackMapping: { findMany: jest.fn(async () => []) },
        dislikedEntity: {
            findMany: jest.fn(),
        },
        trackEmbedding: { count: jest.fn() },
        $queryRaw: jest.fn(),
    },
}));

jest.mock("../../utils/redis", () => ({ redisClient: {} }));

jest.mock("../../services/hybridSimilarity", () => ({
    findSimilarTracks: jest.fn(),
}));

// The track-embedding service routes its ANN sites through the F14 helper,
// which applies ivfflat.probes in a transaction. Mock it at that boundary so
// these tests still assert route BEHAVIOUR on canned neighbour rows. Plain
// embedding lookups use the mocked prisma.$queryRaw boundary.
jest.mock("../../utils/annQuery", () => ({
    runAnnQuery: jest.fn(),
}));

jest.mock("../../services/umapProjection", () => ({
    computeMapProjection: jest.fn(),
}));

jest.mock("../../services/embeddingSpaces", () => ({
    getActiveSpace: jest.fn(async () => ({
        id: "space-active",
        family: "clap-music-audioset",
        checkpointHash: "checkpoint-hash",
        dim: 512,
        preprocessing: {},
    })),
    findRegisteredProviderEmbeddingSpace: (...args: unknown[]) =>
        mockFindRegisteredProviderSpace(...args),
}));

jest.mock("../../utils/embedding", () => {
    const actual = jest.requireActual("../../utils/embedding");
    return {
        ...actual,
        parseEmbedding: jest.fn((text: string) => {
            const values = text
                .replace(/[\[\]]/g, "")
                .split(",")
                .map(Number);
            return values;
        }),
    };
});

jest.mock("../../services/vibeVocabulary", () => ({
    loadVocabulary: jest.fn(),
    getVocabularyForSpace: jest.fn(() => null),
    expandQueryWithVocabulary: jest.fn((embedding: number[]) => ({
        embedding,
        genreConfidence: 0,
        matchedTerms: [],
    })),
    rerankWithFeatures: jest.fn((tracks: unknown[]) => tracks),
}));

import router from "../vibe";
import { prisma } from "../../utils/db";
import { findSimilarTracks } from "../../services/hybridSimilarity";
import { runAnnQuery } from "../../utils/annQuery";
import { computeMapProjection } from "../../services/umapProjection";
import {
    getVocabularyForSpace,
    expandQueryWithVocabulary,
    rerankWithFeatures,
} from "../../services/vibeVocabulary";

const mockTrackCount = prisma.track.count as jest.Mock;
const mockTrackFindUnique = prisma.track.findUnique as jest.Mock;
const mockLikedTrackFindMany = prisma.likedTrack.findMany as jest.Mock;
const mockDislikedEntityFindMany = prisma.dislikedEntity.findMany as jest.Mock;
const mockQueryRaw = prisma.$queryRaw as jest.Mock;
const mockFindSimilarTracks = findSimilarTracks as jest.Mock;
const mockRunAnnQuery = runAnnQuery as jest.Mock;
const mockComputeMapProjection = computeMapProjection as jest.Mock;
const mockGetVocabularyForSpace = getVocabularyForSpace as jest.Mock;
const mockExpandQueryWithVocabulary = expandQueryWithVocabulary as jest.Mock;
const mockRerankWithFeatures = rerankWithFeatures as jest.Mock;

function getGetHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) => entry.route?.path === path && entry.route?.methods?.get,
    );
    if (!layer) {
        throw new Error(`Route not found: ${path}`);
    }
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function getPostHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.post,
    );
    if (!layer) {
        throw new Error(`Route not found: ${path}`);
    }
    return layer.route.stack[layer.route.stack.length - 1].handle;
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

describe("vibe search transport compatibility", () => {
    const mapHandler = getGetHandler("/map");
    const similarHandler = getGetHandler("/similar/:trackId");
    const statusHandler = getGetHandler("/status");
    const searchHandler = getPostHandler("/search");

    beforeEach(() => {
        jest.clearAllMocks();
        invalidateTextEmbeddingProviderSpaceCache();
        mockVibeProviderUrl = "http://vibe-provider:8090";
        mockTrackCount.mockResolvedValue(0);
        mockTrackFindUnique.mockResolvedValue(null);
        mockFetchProviderSpace.mockResolvedValue({
            family: "clap-music-audioset",
            checkpointHash: "checkpoint-hash",
            dim: 512,
            sampleRateHz: 48_000,
            preprocessing: {},
            revision: "test",
            textTower: true,
        });
        mockFindRegisteredProviderSpace.mockResolvedValue(null);
        mockProviderEmbedText.mockResolvedValue([0.6, 0.8]);
        mockQueryRaw.mockResolvedValue([]);
        mockRunAnnQuery.mockResolvedValue([]);
        mockLikedTrackFindMany.mockResolvedValue([]);
        mockDislikedEntityFindMany.mockResolvedValue([]);
        mockFindSimilarTracks.mockResolvedValue([]);
        mockComputeMapProjection.mockResolvedValue({
            tracks: [],
            trackCount: 0,
            computedAt: "2026-03-14T00:00:00.000Z",
        });
        mockGetVocabularyForSpace.mockReturnValue(null);
        mockExpandQueryWithVocabulary.mockImplementation(
            (embedding: number[]) => ({
                embedding,
                genreConfidence: 0,
                matchedTerms: [],
            }),
        );
        mockRerankWithFeatures.mockImplementation(
            (tracks: unknown[]) => tracks,
        );
    });

    it("returns vibe map projection data and handles projection errors", async () => {
        mockComputeMapProjection.mockResolvedValueOnce({
            status: "ready",
            data: {
                tracks: [
                    {
                        id: "track-1",
                        x: 0.25,
                        y: 0.75,
                        title: "Track One",
                        artist: "Artist One",
                        artistId: "artist-1",
                        albumId: "album-1",
                        coverUrl: null,
                        dominantMood: "moodHappy",
                        moodScore: 0.9,
                        moods: { moodHappy: 0.9 },
                        energy: 0.8,
                        valence: 0.7,
                    },
                ],
                trackCount: 1,
                computedAt: "2026-03-14T12:00:00.000Z",
            },
        });

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await mapHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                trackCount: 1,
                computedAt: "2026-03-14T12:00:00.000Z",
                tracks: [
                    expect.objectContaining({
                        id: "track-1",
                        x: 0.25,
                        y: 0.75,
                    }),
                ],
            }),
        );

        mockComputeMapProjection.mockRejectedValueOnce(
            new Error("projection failed"),
        );
        const errRes = createRes();
        await mapHandler(req, errRes);

        expect(errRes.statusCode).toBe(500);
        expect(errRes.body).toEqual({
            error: "Failed to compute map projection",
        });

        mockComputeMapProjection.mockResolvedValueOnce({
            status: "building",
        });
        const buildingRes = createRes();
        await mapHandler(req, buildingRes);

        expect(buildingRes.statusCode).toBe(202);
        expect(buildingRes.body).toEqual({ building: true });

        mockComputeMapProjection.mockResolvedValueOnce({
            status: "failed",
            attempt: 2,
            error: "internal database detail",
            failedAt: "2026-08-19T12:00:00.000Z",
            retryAt: "2026-08-19T12:15:00.000Z",
        });
        const failedRes = createRes();
        await mapHandler(req, failedRes);

        expect(failedRes.statusCode).toBe(202);
        expect(failedRes.body).toEqual({
            building: true,
            failed: true,
            attempt: 2,
            retryAt: "2026-08-19T12:15:00.000Z",
            error: "Vibe map build failed",
        });
    });

    it("handles similar-track route success, empty, and error branches", async () => {
        mockFindSimilarTracks.mockResolvedValueOnce([]);
        const missingReq = {
            params: { trackId: "t-1" },
            query: {},
            user: { id: "user-1" },
        } as any;
        const missingRes = createRes();
        await similarHandler(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.body.error).toBe("No similar tracks found");

        mockFindSimilarTracks.mockResolvedValueOnce([
            {
                id: "t-2",
                title: "Related",
                distance: 0.2,
                similarity: 0.9,
                albumId: "a-1",
                albumTitle: "Album 1",
                albumCoverUrl: null,
                artistId: "ar-1",
                artistName: "Artist 1",
                loudnessLufs: -16.8,
                truePeakDb: -1.2,
                albumLoudnessLufs: -17.9,
                albumTruePeakDb: -0.8,
            },
        ]);
        const okReq = {
            params: { trackId: "t-1" },
            query: { limit: "10" },
            user: { id: "user-1" },
        } as any;
        const okRes = createRes();
        await similarHandler(okReq, okRes);
        expect(okRes.statusCode).toBe(200);
        expect(okRes.body).toEqual(
            expect.objectContaining({
                sourceTrackId: "t-1",
                tracks: [
                    expect.objectContaining({
                        id: "t-2",
                        title: "Related",
                        distance: 0.2,
                        similarity: 0.9,
                        loudnessLufs: -16.8,
                        truePeakDb: -1.2,
                        album: expect.objectContaining({
                            id: "a-1",
                            title: "Album 1",
                            albumLoudnessLufs: -17.9,
                            albumTruePeakDb: -0.8,
                        }),
                        artist: expect.objectContaining({
                            id: "ar-1",
                            name: "Artist 1",
                        }),
                    }),
                ],
            }),
        );

        mockFindSimilarTracks.mockRejectedValueOnce(
            new Error("similar failed"),
        );
        const errReq = {
            params: { trackId: "t-1" },
            query: {},
            user: { id: "user-1" },
        } as any;
        const errRes = createRes();
        await similarHandler(errReq, errRes);
        expect(errRes.statusCode).toBe(500);
        expect(errRes.body).toEqual({ error: "Failed to find similar tracks" });
    });

    it("leaves out disliked similar tracks and lifts liked ones", async () => {
        mockFindSimilarTracks.mockResolvedValueOnce([
            {
                id: "track-disliked",
                title: "Disliked",
                distance: 0.18,
                similarity: 0.86,
                albumId: "a-1",
                albumTitle: "Album 1",
                albumCoverUrl: null,
                artistId: "ar-1",
                artistName: "Artist 1",
            },
            {
                id: "track-neutral",
                title: "Neutral",
                distance: 0.19,
                similarity: 0.855,
                albumId: "a-3",
                albumTitle: "Album 3",
                albumCoverUrl: null,
                artistId: "ar-3",
                artistName: "Artist 3",
            },
            {
                id: "track-liked",
                title: "Liked",
                distance: 0.2,
                similarity: 0.85,
                albumId: "a-2",
                albumTitle: "Album 2",
                albumCoverUrl: null,
                artistId: "ar-2",
                artistName: "Artist 2",
            },
        ]);
        mockLikedTrackFindMany.mockResolvedValue([
            {
                trackId: "track-liked",
                likedAt: new Date("2026-02-19T12:00:00.000Z"),
            },
        ]);
        mockDislikedEntityFindMany.mockResolvedValue([
            {
                entityId: "track-disliked",
                dislikedAt: new Date("2026-02-19T12:00:00.000Z"),
            },
        ]);

        const req = {
            params: { trackId: "source-track" },
            query: { limit: "20" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();
        await similarHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.tracks.map(({ id }: any) => id)).toEqual([
            "track-liked",
            "track-neutral",
        ]);
        expect(res.body.tracks[0].similarity).toBeGreaterThan(0.85);
    });

    it("handles vibe status route success and error branches", async () => {
        mockTrackCount.mockResolvedValueOnce(10);
        (prisma.trackEmbedding.count as jest.Mock).mockResolvedValueOnce(4);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await statusHandler(req, res);
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            totalTracks: 10,
            embeddedTracks: 4,
            progress: 40,
            isComplete: false,
        });

        mockTrackCount.mockRejectedValueOnce(new Error("status failed"));
        const errRes = createRes();
        await statusHandler(req, errRes);
        expect(errRes.statusCode).toBe(500);
        expect(errRes.body).toEqual({
            error: "Failed to get embedding status",
        });
    });

    it("uses the provider and active space for steady-state text search", async () => {
        mockRunAnnQuery.mockResolvedValue([
            {
                id: "track-1",
                title: "Track One",
                duration: 180,
                trackNo: 1,
                distance: 0.4,
                albumId: "album-1",
                albumTitle: "Album One",
                albumCoverUrl: null,
                artistId: "artist-1",
                artistName: "Artist One",
                energy: 0.8,
                valence: 0.7,
                danceability: 0.6,
                acousticness: 0.1,
                instrumentalness: 0.05,
                arousal: 0.7,
                speechiness: 0.12,
            },
        ]);

        const req = {
            body: {
                query: "  upbeat synthwave  ",
                limit: 20,
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await searchHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                query: "upbeat synthwave",
                totalAboveThreshold: 1,
                tracks: [
                    expect.objectContaining({
                        id: "track-1",
                        title: "Track One",
                    }),
                ],
            }),
        );
        expect(mockProviderEmbedText).toHaveBeenCalledWith("upbeat synthwave", {
            id: "space-active",
            dim: 512,
            family: "clap-music-audioset",
            checkpointHash: "checkpoint-hash",
        });
        expect(mockRunAnnQuery.mock.calls[0][0].values).toContain(
            "space-active",
        );
    });

    describe("provider space routing", () => {
        beforeEach(() => {
            mockRunAnnQuery.mockResolvedValue([
                {
                    id: "track-provider",
                    title: "Provider Track",
                    duration: 180,
                    trackNo: 1,
                    distance: 0.2,
                    albumId: "album-1",
                    albumTitle: "Album One",
                    albumCoverUrl: null,
                    artistId: "artist-1",
                    artistName: "Artist One",
                    energy: 0.8,
                    valence: 0.7,
                    danceability: 0.6,
                    acousticness: 0.1,
                    instrumentalness: 0.05,
                    arousal: 0.7,
                    speechiness: 0.12,
                },
            ]);
        });

        it("queries a registered migrating provider space", async () => {
            mockFetchProviderSpace.mockResolvedValue({
                family: "dclap-student",
                checkpointHash: "student-checkpoint",
                dim: 512,
                sampleRateHz: 48_000,
                preprocessing: {},
                revision: "test",
                textTower: true,
            });
            mockFindRegisteredProviderSpace.mockResolvedValue({
                id: "space-migrating",
                family: "dclap-student",
                checkpointHash: "student-checkpoint",
                dim: 512,
                preprocessing: {},
                status: "migrating",
                retiredAt: null,
                createdAt: new Date("2026-08-17T00:00:00.000Z"),
            });
            const req = {
                body: { query: "  quiet focus  ", limit: 10 },
                user: { id: "user-1" },
            } as any;
            const res = createRes();

            await searchHandler(req, res);

            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual(
                expect.objectContaining({
                    query: "quiet focus",
                    tracks: [expect.objectContaining({ id: "track-provider" })],
                }),
            );
            expect(mockProviderEmbedText).toHaveBeenCalledWith("quiet focus", {
                id: "space-migrating",
                dim: 512,
                family: "dclap-student",
                checkpointHash: "student-checkpoint",
            });
            expect(mockRunAnnQuery.mock.calls[0][0].values).toContain(
                "space-migrating",
            );
        });

        it("rejects an unregistered provider space", async () => {
            mockFetchProviderSpace.mockResolvedValue({
                family: "unknown-provider",
                checkpointHash: "unknown-checkpoint",
                dim: 512,
                sampleRateHz: 48_000,
                preprocessing: {},
                revision: "test",
                textTower: true,
            });
            mockFindRegisteredProviderSpace.mockResolvedValue(null);
            const res = createRes();

            await searchHandler(
                {
                    body: { query: "quiet focus" },
                    user: { id: "user-1" },
                } as any,
                res,
            );

            expect(res.statusCode).toBe(502);
            expect(res.body).toEqual({
                error: "Text embedding provider returned an invalid response",
            });
            expect(mockProviderEmbedText).not.toHaveBeenCalled();
            expect(mockRunAnnQuery).not.toHaveBeenCalled();
        });

        it("reports the feature unavailable when provider mode is off", async () => {
            mockVibeProviderUrl = undefined;
            const res = createRes();

            await searchHandler(
                {
                    body: { query: "quiet focus" },
                    user: { id: "user-1" },
                } as any,
                res,
            );

            expect(res.statusCode).toBe(503);
            expect(res.body).toEqual({
                error: "Text embedding service unavailable",
            });
            expect(mockFetchProviderSpace).not.toHaveBeenCalled();
            expect(mockProviderEmbedText).not.toHaveBeenCalled();
        });

        it("maps an unavailable provider to the canonical 503 response", async () => {
            const { VibeProviderUnavailableError } = jest.requireMock(
                "../../services/vibeProvider",
            ) as { VibeProviderUnavailableError: new () => Error };
            mockProviderEmbedText.mockRejectedValueOnce(
                new VibeProviderUnavailableError(),
            );
            const req = {
                body: { query: "quiet focus" },
                user: { id: "user-1" },
            } as any;
            const res = createRes();

            await searchHandler(req, res);

            expect(res.statusCode).toBe(503);
            expect(res.body).toEqual({
                error: "Text embedding service unavailable",
            });
            expect(mockRunAnnQuery).not.toHaveBeenCalled();
        });

        it.each([
            "VibeProviderContractError",
            "VibeProviderSpaceMismatchError",
        ] as const)("maps %s to the canonical 502 response", async (name) => {
            const providerErrors = jest.requireMock(
                "../../services/vibeProvider",
            ) as Record<typeof name, new () => Error>;
            mockProviderEmbedText.mockRejectedValueOnce(
                new providerErrors[name](),
            );
            const req = {
                body: { query: "quiet focus" },
                user: { id: "user-1" },
            } as any;
            const res = createRes();

            await searchHandler(req, res);

            expect(res.statusCode).toBe(502);
            expect(res.body).toEqual({
                error: "Text embedding provider returned an invalid response",
            });
            expect(mockRunAnnQuery).not.toHaveBeenCalled();
        });

        it("maps a provider-generated 503 to the canonical 503 response", async () => {
            const { VibeProviderServerError } = jest.requireMock(
                "../../services/vibeProvider",
            ) as { VibeProviderServerError: new () => Error };
            mockProviderEmbedText.mockRejectedValueOnce(
                new VibeProviderServerError(),
            );
            const res = createRes();

            await searchHandler(
                {
                    body: { query: "quiet focus" },
                    user: { id: "user-1" },
                } as any,
                res,
            );

            expect(res.statusCode).toBe(503);
            expect(res.body).toEqual({
                error: "Text embedding service unavailable",
            });
        });
    });

    it("validates query length before provider work", async () => {
        const badReq = { body: { query: "a" }, user: { id: "user-1" } } as any;
        const badRes = createRes();
        await searchHandler(badReq, badRes);
        expect(badRes.statusCode).toBe(400);
        expect(badRes.body).toEqual({
            error: "Query must be at least 2 characters",
        });
        expect(mockProviderEmbedText).not.toHaveBeenCalled();
    });

    it("rejects over-long search queries before provider work", async () => {
        const req = {
            body: { query: "q".repeat(513) },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await searchHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Query must be at most 512 characters",
        });
        expect(mockProviderEmbedText).not.toHaveBeenCalled();
    });

    it("maps a bounded embedding scan timeout to the canonical 504 response", async () => {
        mockRunAnnQuery.mockRejectedValueOnce(
            new Error("Vibe text search query timed out"),
        );
        const res = createRes();

        await searchHandler(
            {
                body: { query: "quiet focus" },
                user: { id: "user-1" },
            } as any,
            res,
        );

        expect(res.statusCode).toBe(504);
        expect(res.body).toEqual({
            error: "Text embedding service unavailable",
        });
    });

    it("expands and reranks vibe search results when vocabulary matches exist", async () => {
        mockProviderEmbedText.mockResolvedValueOnce([0.5, 0.25]);
        mockGetVocabularyForSpace.mockReturnValueOnce({ id: "mock-vocab" });
        mockExpandQueryWithVocabulary.mockReturnValueOnce({
            embedding: [0.6, 0.3],
            genreConfidence: 0.8,
            matchedTerms: [{ name: "energetic" }],
        });
        mockRunAnnQuery.mockResolvedValueOnce([
            {
                id: "track-2",
                title: "Track Two",
                duration: 200,
                trackNo: 2,
                distance: 0.5,
                albumId: "album-2",
                albumTitle: "Album Two",
                albumCoverUrl: null,
                artistId: "artist-2",
                artistName: "Artist Two",
                energy: 0.9,
                valence: 0.7,
                danceability: 0.8,
                acousticness: 0.1,
                instrumentalness: 0.05,
                arousal: 0.8,
                speechiness: 0.09,
            },
        ]);
        mockRerankWithFeatures.mockReturnValueOnce([
            {
                id: "track-2",
                title: "Track Two",
                duration: 200,
                trackNo: 2,
                distance: 0.5,
                finalScore: 0.91,
                albumId: "album-2",
                albumTitle: "Album Two",
                albumCoverUrl: null,
                artistId: "artist-2",
                artistName: "Artist Two",
                energy: 0.9,
                valence: 0.7,
                danceability: 0.8,
                acousticness: 0.1,
                instrumentalness: 0.05,
                arousal: 0.8,
                speechiness: 0.09,
            },
        ]);

        const req = {
            body: { query: "energetic workout", minSimilarity: 0.7, limit: 5 },
            user: { id: "user-1" },
        } as any;
        const res = createRes();
        await searchHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                query: "energetic workout",
                tracks: [
                    expect.objectContaining({
                        id: "track-2",
                        similarity: 0.91,
                    }),
                ],
                debug: expect.objectContaining({
                    matchedTerms: ["energetic"],
                    genreConfidence: 0.8,
                }),
            }),
        );
        expect(mockGetVocabularyForSpace).toHaveBeenCalledWith({
            family: "clap-music-audioset",
            checkpointHash: "checkpoint-hash",
        });
        expect(mockExpandQueryWithVocabulary).toHaveBeenCalled();
        expect(mockRerankWithFeatures).toHaveBeenCalled();
    });

    describe("song-path", () => {
        const pathHandler = getGetHandler("/path");

        it("returns interpolated tracks between two endpoints", async () => {
            // Source and target embeddings (plain lookups, still prisma.$queryRaw)
            mockQueryRaw
                .mockResolvedValueOnce([{ embedding: "[1,0,0]" }]) // from
                .mockResolvedValueOnce([{ embedding: "[0,0,1]" }]); // to
            // Per-step nearest-neighbour search routes through the ANN helper
            mockRunAnnQuery
                .mockResolvedValueOnce([
                    {
                        id: "mid-1",
                        title: "Mid One",
                        distance: 0.1,
                        albumId: "a-1",
                        albumTitle: "A1",
                        albumCoverUrl: null,
                        artistId: "ar-1",
                        artistName: "Artist 1",
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        id: "mid-2",
                        title: "Mid Two",
                        distance: 0.15,
                        albumId: "a-2",
                        albumTitle: "A2",
                        albumCoverUrl: null,
                        artistId: "ar-2",
                        artistName: "Artist 2",
                    },
                ]);

            const req = {
                query: { from: "track-start", to: "track-end", steps: "2" },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await pathHandler(req, res);

            expect(res.statusCode).toBe(200);
            expect(res.body.steps).toHaveLength(2);
            expect(res.body.steps[0]).toEqual(
                expect.objectContaining({ id: "mid-1" }),
            );
        });

        it("returns 400 when from or to track IDs are missing", async () => {
            const req = {
                query: { from: "track-1" },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await pathHandler(req, res);

            expect(res.statusCode).toBe(400);
        });

        it("returns 404 when an endpoint track has no embedding", async () => {
            mockQueryRaw.mockResolvedValueOnce([]); // from embedding missing

            const req = {
                query: { from: "track-missing", to: "track-end", steps: "3" },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await pathHandler(req, res);

            expect(res.statusCode).toBe(404);
        });
    });

    describe("alchemy", () => {
        const alchemyHandler = getPostHandler("/alchemy");

        it("blends multiple track embeddings and returns matching tracks", async () => {
            // One batched embedding lookup for the ingredients (plain prisma.$queryRaw)
            mockQueryRaw.mockResolvedValueOnce([
                { trackId: "track-a", embedding: "[1,0,0]" },
                { trackId: "track-b", embedding: "[0,1,0]" },
            ]);
            // Nearest-neighbour search from the blended embedding via the ANN helper
            mockRunAnnQuery.mockResolvedValueOnce([
                {
                    id: "result-1",
                    title: "Blended Hit",
                    distance: 0.2,
                    albumId: "a-1",
                    albumTitle: "A1",
                    albumCoverUrl: null,
                    artistId: "ar-1",
                    artistName: "Artist 1",
                },
            ]);

            const req = {
                body: { trackIds: ["track-a", "track-b"], limit: 10 },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await alchemyHandler(req, res);

            expect(res.statusCode).toBe(200);
            expect(res.body.tracks).toHaveLength(1);
            expect(res.body.tracks[0]).toEqual(
                expect.objectContaining({ id: "result-1" }),
            );
        });

        it("applies custom weights to ingredient embeddings", async () => {
            mockQueryRaw.mockResolvedValueOnce([
                { trackId: "track-a", embedding: "[1,0,0]" },
                { trackId: "track-b", embedding: "[0,1,0]" },
            ]);
            mockRunAnnQuery.mockResolvedValueOnce([
                {
                    id: "result-1",
                    title: "Weighted",
                    distance: 0.1,
                    albumId: "a-1",
                    albumTitle: "A1",
                    albumCoverUrl: null,
                    artistId: "ar-1",
                    artistName: "Artist 1",
                },
            ]);

            const req = {
                body: {
                    trackIds: ["track-a", "track-b"],
                    weights: [0.8, 0.2],
                    limit: 5,
                },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await alchemyHandler(req, res);

            expect(res.statusCode).toBe(200);
            expect(res.body.tracks).toHaveLength(1);
        });

        it("returns 400 when fewer than 2 track IDs are provided", async () => {
            const req = {
                body: { trackIds: ["track-only-one"] },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await alchemyHandler(req, res);

            expect(res.statusCode).toBe(400);
        });

        it("returns 404 when an ingredient track has no embedding", async () => {
            mockQueryRaw.mockResolvedValueOnce([
                { trackId: "track-a", embedding: "[1,0,0]" }, // second track missing
            ]);

            const req = {
                body: { trackIds: ["track-a", "track-missing"], limit: 10 },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await alchemyHandler(req, res);

            expect(res.statusCode).toBe(404);
        });

        it("returns 400 when weights sum to zero (all-negative weights floored to 0 would otherwise NaN the blend)", async () => {
            mockQueryRaw.mockResolvedValueOnce([
                { trackId: "track-a", embedding: "[1,0,0]" },
                { trackId: "track-b", embedding: "[0,1,0]" },
            ]);

            const req = {
                body: { trackIds: ["track-a", "track-b"], weights: [0, 0] },
                user: { id: "user-1" },
            } as any;
            const res = createRes();
            await alchemyHandler(req, res);

            expect(res.statusCode).toBe(400);
            expect(res.body.error).toBe("weights must sum to a positive value");
            // Must reject before ever reaching the NaN-bearing blend/ANN query.
            expect(mockRunAnnQuery).not.toHaveBeenCalled();
        });
    });
});
