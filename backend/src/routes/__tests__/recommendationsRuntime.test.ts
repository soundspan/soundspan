jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (_req: any, _res: any, next: () => void) => next(),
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
        similarArtist: {
            findMany: jest.fn(),
        },
        ownedAlbum: {
            findMany: jest.fn(),
        },
        album: {
            groupBy: jest.fn(),
            findMany: jest.fn(),
            findUnique: jest.fn(),
        },
        artist: {
            findUnique: jest.fn(),
            findMany: jest.fn(),
        },
        track: {
            findUnique: jest.fn(),
            findMany: jest.fn(),
        },
    },
}));

jest.mock("../../services/lastfm", () => ({
    lastFmService: {
        getSimilarTracks: jest.fn(),
    },
}));

const mockGetSimilarArtists = jest.fn();
jest.mock("../../services/musicData/similarArtists", () => ({
    getSimilarArtists: mockGetSimilarArtists,
}));

jest.mock("../../services/musicData/sources", () => ({
    withinPageTime: (load: () => Promise<unknown>) => load(),
}));

const mockListSuggestions = jest.fn();
const mockSetHidden = jest.fn();
const mockFindImage = jest.fn();
jest.mock("../../services/listenerDiscovery/artistSuggestions", () => ({
    MAX_SUGGESTIONS: 20,
    listArtistSuggestions: (...args: unknown[]) => mockListSuggestions(...args),
    setSuggestionHidden: (...args: unknown[]) => mockSetHidden(...args),
    findSuggestionImage: (...args: unknown[]) => mockFindImage(...args),
}));

const mockListReleases = jest.fn();
jest.mock("../../services/listenerDiscovery/newReleases", () => ({
    MAX_NEW_RELEASES: 20,
    listNewReleases: (...args: unknown[]) => mockListReleases(...args),
}));

const mockListTrending = jest.fn();
jest.mock("../../services/listenerDiscovery/trendingSongs", () => ({
    MAX_TRENDING_SONGS: 20,
    listTrendingSongs: (...args: unknown[]) => mockListTrending(...args),
}));

import router from "../recommendations";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { lastFmService } from "../../services/lastfm";
import { createMockJsonResponse } from "./helpers/mockJsonResponse";

const mockSimilarArtistFindMany = prisma.similarArtist.findMany as jest.Mock;
const mockOwnedAlbumFindMany = prisma.ownedAlbum.findMany as jest.Mock;
const mockAlbumGroupBy = prisma.album.groupBy as jest.Mock;
const mockAlbumFindMany = prisma.album.findMany as jest.Mock;
const mockAlbumFindUnique = prisma.album.findUnique as jest.Mock;
const mockArtistFindUnique = prisma.artist.findUnique as jest.Mock;
const mockArtistFindMany = prisma.artist.findMany as jest.Mock;
const mockTrackFindUnique = prisma.track.findUnique as jest.Mock;
const mockTrackFindMany = prisma.track.findMany as jest.Mock;
const mockLastfmSimilarTracks = lastFmService.getSimilarTracks as jest.Mock;

function getHandler(path: string, method: string) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer) throw new Error(`${method} route not found: ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

const getGetHandler = (path: string) => getHandler(path, "get");

const createRes = createMockJsonResponse;

describe("recommendations routes runtime", () => {
    const getForYou = getGetHandler("/for-you");
    const getRecommendations = getGetHandler("/");
    const getAlbumRecommendations = getGetHandler("/albums");
    const getTrackRecommendations = getGetHandler("/tracks");

    beforeEach(() => {
        jest.clearAllMocks();
        mockGetSimilarArtists.mockResolvedValue([]);

        mockSimilarArtistFindMany.mockResolvedValue([]);
        mockOwnedAlbumFindMany.mockResolvedValue([]);
        mockAlbumGroupBy.mockResolvedValue([]);
        mockAlbumFindMany.mockResolvedValue([]);
        mockAlbumFindUnique.mockResolvedValue(null);
        mockArtistFindUnique.mockResolvedValue(null);
        mockArtistFindMany.mockResolvedValue([]);
        mockTrackFindUnique.mockResolvedValue(null);
        mockTrackFindMany.mockResolvedValue([]);
        mockLastfmSimilarTracks.mockResolvedValue([]);
    });

    describe("for you", () => {
        const user = { id: "u1" };
        const suggestion = { id: "s1", name: "Rec One" };

        it.each([
            [undefined, 10],
            ["5", 5],
            ["0", 1],
            ["900", 20],
            ["many", 10],
        ])("with limit %s asks for %i suggestions", async (limit, expected) => {
            mockListSuggestions.mockResolvedValue([suggestion]);
            const res = createRes();
            await getForYou({ user, query: { limit } } as any, res);
            expect(res.body).toEqual({ artists: [suggestion] });
            expect(mockListSuggestions).toHaveBeenCalledWith("u1", expected);
        });

        it("passes a failure to the error handler", async () => {
            const failure = new Error("db fail");
            mockListSuggestions.mockRejectedValue(failure);
            const next = jest.fn();
            await getForYou({ user, query: {} } as any, createRes(), next);
            expect(next).toHaveBeenCalledWith(failure);
        });

        it.each([
            ["put", true],
            ["delete", false],
        ])(
            "%s stores hidden=%s for the caller only",
            async (method, hidden) => {
                mockSetHidden.mockResolvedValue(true);
                const res = createRes();
                (res as any).end = jest.fn(() => res);
                const handler = getHandler("/for-you/:id/hidden", method);
                await handler({ user, params: { id: "s1" } } as any, res);
                expect(res.statusCode).toBe(204);
                expect(mockSetHidden).toHaveBeenCalledWith("u1", "s1", hidden);
            },
        );

        it("answers 404 for a suggestion of somebody else", async () => {
            mockSetHidden.mockResolvedValue(false);
            mockFindImage.mockResolvedValue(null);
            const req = { user, params: { id: "other" } } as any;
            for (const [path, method] of [
                ["/for-you/:id/hidden", "put"],
                ["/for-you/:id/hidden", "delete"],
                ["/for-you/:id/image", "get"],
            ]) {
                const res = createRes();
                await getHandler(path, method)(req, res);
                expect(res.statusCode).toBe(404);
            }
        });

        it("returns the looked-up picture", async () => {
            mockFindImage.mockResolvedValue({ coverArt: "https://img/1" });
            const res = createRes();
            const handler = getHandler("/for-you/:id/image", "get");
            await handler({ user, params: { id: "s1" } } as any, res);
            expect(res.body).toEqual({ coverArt: "https://img/1" });
            expect(mockFindImage).toHaveBeenCalledWith("u1", "s1");
        });
    });

    it.each([
        [undefined, 20],
        ["0", 1],
        ["900", 20],
    ])("with limit %s asks for %i new releases", async (limit, expected) => {
        const shelf = { releases: [], isPending: true };
        mockListReleases.mockResolvedValue(shelf);
        const res = createRes();
        const req = { user: { id: "u1" }, query: { limit } } as any;
        await getGetHandler("/releases")(req, res);
        expect(mockListReleases).toHaveBeenCalledWith("u1", expected);
        expect(res.body).toEqual(shelf);
    });

    it.each([
        [undefined, 20],
        ["0", 1],
        ["900", 20],
    ])("with limit %s asks for %i trending songs", async (limit, expected) => {
        mockListTrending.mockResolvedValue([{ id: "song" }]);
        const res = createRes();
        const req = { user: { id: "u1" }, query: { limit } } as any;
        await getGetHandler("/trending")(req, res);
        expect(mockListTrending).toHaveBeenCalledWith("u1", expected);
        expect(res.body).toEqual({ songs: [{ id: "song" }] });
    });

    it("validates seedArtistId for /recommendations", async () => {
        const req = { query: {} } as any;
        const res = createRes();

        await getRecommendations(req, res);
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "seedArtistId required" });
    });

    it("returns artist recommendations with owned album metadata", async () => {
        mockArtistFindUnique.mockResolvedValue({
            id: "seed-1",
            name: "Seed Artist",
        });
        mockSimilarArtistFindMany.mockResolvedValue([
            { toArtistId: "sim-1", weight: 0.9 },
            { toArtistId: "sim-2", weight: 0.7 },
        ]);
        mockArtistFindMany.mockResolvedValue([
            { id: "sim-1", mbid: "mbid-1", name: "Similar One", heroUrl: null },
            { id: "sim-2", mbid: "mbid-2", name: "Similar Two", heroUrl: null },
        ]);
        mockAlbumFindMany.mockResolvedValue([
            { id: "al-1", artistId: "sim-1", rgMbid: "rg-1", year: 2024 },
            { id: "al-2", artistId: "sim-1", rgMbid: "rg-2", year: 2023 },
            { id: "al-3", artistId: "sim-2", rgMbid: "rg-3", year: 2022 },
        ]);
        mockOwnedAlbumFindMany.mockResolvedValue([
            { artistId: "sim-1", rgMbid: "rg-1" },
        ]);

        const req = { query: { seedArtistId: "seed-1" } } as any;
        const res = createRes();
        await getRecommendations(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.seedArtist).toEqual({
            id: "seed-1",
            name: "Seed Artist",
        });
        expect(res.body.recommendations).toHaveLength(2);
        expect(res.body.recommendations[0].topAlbums[0]).toEqual(
            expect.objectContaining({ rgMbid: "rg-1", owned: true }),
        );
        expect(res.body.recommendations[1].topAlbums[0]).toEqual(
            expect.objectContaining({ rgMbid: "rg-3", owned: false }),
        );
    });

    it("returns 404 when seed artist does not exist", async () => {
        mockArtistFindUnique.mockResolvedValue(null);
        const req = { query: { seedArtistId: "missing" } } as any;
        const res = createRes();

        await getRecommendations(req, res);
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Artist not found" });
    });

    it("returns empty recommendations for seed artists with no similar artists", async () => {
        mockArtistFindUnique.mockResolvedValue({
            id: "seed-1",
            name: "Seed Artist",
        });
        mockSimilarArtistFindMany.mockResolvedValue([]);
        mockArtistFindMany.mockResolvedValue([]);
        mockAlbumFindMany.mockResolvedValue([]);
        mockOwnedAlbumFindMany.mockResolvedValue([]);

        const req = { query: { seedArtistId: "seed-1" } } as any;
        const res = createRes();
        await getRecommendations(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            seedArtist: {
                id: "seed-1",
                name: "Seed Artist",
            },
            recommendations: [],
        });
    });

    it("validates and resolves album recommendations", async () => {
        const missingReq = { query: {} } as any;
        const missingRes = createRes();
        await getAlbumRecommendations(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(400);

        mockAlbumFindUnique.mockResolvedValue({
            id: "seed-album",
            title: "Seed Album",
            artistId: "artist-seed",
            artist: { name: "Seed Artist" },
            tracks: [
                {
                    trackGenres: [{ genre: { name: "rock" } }],
                },
            ],
        });
        mockSimilarArtistFindMany.mockResolvedValue([
            { toArtistId: "sa-1" },
            { toArtistId: "sa-2" },
        ]);
        mockAlbumFindMany
            .mockResolvedValueOnce([
                {
                    id: "rec-al-1",
                    artistId: "sa-1",
                    rgMbid: "rg-11",
                    title: "Similar Artist Album",
                    artist: { name: "A1" },
                },
            ])
            .mockResolvedValueOnce([
                {
                    id: "rec-al-2",
                    artistId: "sa-2",
                    rgMbid: "rg-22",
                    title: "Genre Match Album",
                    artist: { name: "A2" },
                },
                {
                    id: "rec-al-1",
                    artistId: "sa-1",
                    rgMbid: "rg-11",
                    title: "Similar Artist Album",
                    artist: { name: "A1" },
                },
            ]);
        mockOwnedAlbumFindMany.mockResolvedValue([{ rgMbid: "rg-11" }]);

        const req = { query: { seedAlbumId: "seed-album" } } as any;
        const res = createRes();
        await getAlbumRecommendations(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.seedAlbum).toEqual({
            id: "seed-album",
            title: "Seed Album",
            artist: "Seed Artist",
        });
        expect(res.body.recommendations).toHaveLength(2);
        expect(res.body.recommendations[0]).toEqual(
            expect.objectContaining({ id: "rec-al-1", owned: true }),
        );
        expect(res.body.recommendations[1]).toEqual(
            expect.objectContaining({ id: "rec-al-2", owned: false }),
        );
    });

    it("skips genre strategy when seed album has no genre tags and deduplicates albums", async () => {
        mockAlbumFindUnique.mockResolvedValue({
            id: "seed-album",
            title: "Seed Album",
            artistId: "artist-seed",
            artist: { name: "Seed Artist" },
            tracks: [{ trackGenres: [] }],
        });
        mockSimilarArtistFindMany.mockResolvedValue([
            { toArtistId: "sa-1" },
            { toArtistId: "sa-1" },
        ]);
        mockAlbumFindMany.mockResolvedValue([
            {
                id: "rec-al-1",
                artistId: "sa-1",
                rgMbid: "rg-11",
                title: "Duplicate Album",
                artist: { id: "sa-1", name: "Artist One" },
            },
            {
                id: "rec-al-1",
                artistId: "sa-1",
                rgMbid: "rg-11",
                title: "Duplicate Album",
                artist: { id: "sa-1", name: "Artist One" },
            },
        ]);
        mockOwnedAlbumFindMany.mockResolvedValue([{ rgMbid: "rg-11" }]);

        const req = { query: { seedAlbumId: "seed-album" } } as any;
        const res = createRes();
        await getAlbumRecommendations(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockAlbumFindMany).toHaveBeenCalledTimes(1);
        expect(res.body.recommendations).toHaveLength(1);
        expect(res.body.recommendations[0]).toEqual(
            expect.objectContaining({
                id: "rec-al-1",
                title: "Duplicate Album",
                owned: true,
            }),
        );
    });

    it("returns 404 for missing seed album in /albums", async () => {
        mockAlbumFindUnique.mockResolvedValue(null);
        const req = { query: { seedAlbumId: "none" } } as any;
        const res = createRes();

        await getAlbumRecommendations(req, res);
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Album not found" });
    });

    it("validates seedTrackId and returns track recommendations with in-library matches", async () => {
        const missingReq = { query: {} } as any;
        const missingRes = createRes();
        await getTrackRecommendations(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(400);

        mockTrackFindUnique.mockResolvedValue({
            id: "seed-track",
            title: "Seed Song",
            album: {
                title: "Seed Album",
                artist: { name: "Seed Artist" },
            },
        });
        mockLastfmSimilarTracks.mockResolvedValue([
            {
                name: "Exact Match Song",
                artist: "Exact Match Artist",
                match: "0.91",
                url: "https://last.fm/exact",
            },
            {
                name: "Unknown Song",
                artist: "Unknown Artist",
                match: "0.67",
                url: "https://last.fm/unknown",
            },
        ]);
        mockTrackFindMany.mockResolvedValue([
            {
                id: "track-1",
                title: "Exact Match Song",
                fileSize: 4_294_967_297n,
                album: {
                    title: "Album One",
                    artist: { name: "Exact Match Artist" },
                },
            },
        ]);

        const req = { query: { seedTrackId: "seed-track" } } as any;
        const res = createRes();
        await getTrackRecommendations(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockTrackFindUnique.mock.calls[0][0].where).toMatchObject({
            id: "seed-track",
            ...TRACK_VISIBLE_WHERE,
            AND: [TRACK_BROWSE_WHERE],
        });
        expect(res.body.seedTrack).toEqual({
            id: "seed-track",
            title: "Seed Song",
            artist: "Seed Artist",
            album: "Seed Album",
        });
        expect(res.body.recommendations).toHaveLength(2);
        expect(JSON.parse(JSON.stringify(res.body)).recommendations[0]).toEqual(
            expect.objectContaining({
                id: "track-1",
                fileSize: 4_294_967_297,
                inLibrary: true,
                similarity: 0.91,
            }),
        );
        expect(res.body.recommendations[1]).toEqual(
            expect.objectContaining({
                title: "Unknown Song",
                artist: "Unknown Artist",
                inLibrary: false,
                lastFmUrl: "https://last.fm/unknown",
            }),
        );
    });

    it("falls back to same-artist library tracks when Last.fm similar tracks are empty", async () => {
        mockTrackFindUnique.mockResolvedValue({
            id: "seed-track",
            title: "Seed Song",
            album: {
                title: "Seed Album",
                artist: {
                    id: "seed-artist-id",
                    name: "Seed Artist",
                },
            },
        });
        mockLastfmSimilarTracks.mockResolvedValue([]);
        mockTrackFindMany.mockResolvedValue([
            {
                id: "fallback-track-1",
                fileSize: 2_147_483_648n,
                title: "Another Seed Artist Song",
                album: {
                    title: "Another Album",
                    artist: {
                        id: "seed-artist-id",
                        name: "Seed Artist",
                    },
                },
            },
        ]);

        const req = { query: { seedTrackId: "seed-track" } } as any;
        const res = createRes();
        await getTrackRecommendations(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockTrackFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    AND: expect.arrayContaining([
                        {
                            id: { not: "seed-track" },
                            album: { artistId: "seed-artist-id" },
                        },
                    ]),
                }),
                take: 20,
            }),
        );
        expect(JSON.parse(JSON.stringify(res.body)).recommendations).toEqual([
            expect.objectContaining({
                id: "fallback-track-1",
                fileSize: 2_147_483_648,
                inLibrary: true,
                recommendationSource: "same-artist-fallback",
                matchConfidence: 100,
            }),
        ]);
    });

    it("recommends library songs of similar artists without Last.fm", async () => {
        mockTrackFindUnique.mockResolvedValue({
            id: "seed-track",
            title: "Sexy Boy",
            album: {
                title: "Moon Safari",
                artist: { id: "air", name: "Air" },
            },
        });
        mockLastfmSimilarTracks.mockResolvedValue([]);
        mockGetSimilarArtists.mockResolvedValue([
            { name: "Röyksopp", match: 1, url: "u" },
            { name: "Royksopp", match: 0.9, url: "u" },
            { name: "AIR", match: 0.8, url: "u" },
            { name: "Unknown", match: 0.5, url: "u" },
        ]);
        mockTrackFindMany.mockImplementation(async ({ where }: any) =>
            where.AND[1].album.artist.normalizedName === "royksopp"
                ? [
                      {
                          id: "eple",
                          fileSize: 1n,
                          title: "Eple",
                          album: { title: "Melody A.M.", artist: {} },
                      },
                  ]
                : [],
        );

        const res = createRes();
        await getTrackRecommendations(
            { query: { seedTrackId: "seed-track" } } as any,
            res,
        );

        expect(JSON.parse(JSON.stringify(res.body)).recommendations).toEqual([
            expect.objectContaining({
                id: "eple",
                similarity: 1,
                recommendationSource: "similar-artist-fallback",
            }),
        ]);
    });

    it("uses the first equally ranked unused recording and keeps unmatched suggestions", async () => {
        const seed = { artist: "Signal", title: "First" };
        const match = {
            name: "Signal Two",
            artist: { name: "Signal" },
            match: 0.97,
        };
        mockLastfmSimilarTracks.mockResolvedValue([match, match, match]);
        const row = {
            title: "Signal Two - 2020 Remaster",
            album: { artist: { name: "Signal" } },
            fileSize: 2_147_483_647n,
        };
        mockTrackFindMany.mockResolvedValue([
            { ...row, id: "z" },
            { ...row, id: "a" },
        ]);
        const res = createRes();
        await getTrackRecommendations({ query: seed }, res);
        expect(mockTrackFindMany).toHaveBeenCalledTimes(1);
        expect(res.body.recommendations).toMatchObject([
            { id: "z", matchConfidence: 100 },
            { id: "a", matchConfidence: 100 },
            { title: "Signal Two", artist: "Signal", inLibrary: false },
        ]);
    });

    it.each([false, true])(
        "keeps album visibility and peer deduplication on each lookup (provider suggestions %s)",
        async (similar) => {
            mockLastfmSimilarTracks.mockResolvedValue(
                similar ? [{ name: "Song", artist: "Signal" }] : [],
            );
            const res = createRes();
            await getTrackRecommendations(
                { query: { artist: "Signal", title: "First" } },
                res,
            );
            expect(res.statusCode).toBe(200);
            expect(mockTrackFindMany).toHaveBeenCalledTimes(similar ? 2 : 1);
            for (const [{ where }] of mockTrackFindMany.mock.calls) {
                expect(where).toMatchObject(TRACK_VISIBLE_WHERE);
                expect(where.AND).toContainEqual(TRACK_BROWSE_WHERE);
            }
        },
    );

    it("rejects unsafe stored sizes without sending a rounded suggestion", async () => {
        mockTrackFindMany.mockResolvedValue([
            { id: "invalid-size", fileSize: 9_007_199_254_740_993n },
        ]);
        const res = createRes();
        await getTrackRecommendations(
            { query: { artist: "Signal", title: "First" } },
            res,
        );
        expect(logger.error).toHaveBeenCalledWith(
            "Failed to get track recommendations",
            { name: "RangeError" },
        );
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to get track recommendations",
        });
    });

    it("honors the requested twenty results when a provider cache returns more", async () => {
        mockLastfmSimilarTracks.mockResolvedValue(
            Array.from({ length: 21 }, (_, i) => ({
                name: "Title " + i,
                artist: "Signal",
            })),
        );
        const res = createRes();
        await getTrackRecommendations(
            { query: { artist: "Signal", title: "First" } },
            res,
        );
        expect(mockLastfmSimilarTracks).toHaveBeenCalledWith(
            "Signal",
            "First",
            20,
        );
        expect(res.body.recommendations).toHaveLength(20);
        expect(res.body.recommendations[19]).toMatchObject({
            title: "Title 19",
        });
    });

    it("filters malformed suggestions and checks title matches before rounding confidence", async () => {
        mockLastfmSimilarTracks.mockResolvedValue([
            null,
            { name: 7 },
            // Both scores round to 72%. Only the second clears the raw cutoff.
            { name: "Sound Places", artist: "Echo Art" },
            { name: "Sound Places", artist: "Echo Summer" },
            { name: "Sound Waves", artist: "Signal" },
        ]);
        mockTrackFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
            {
                id: "recording",
                title: "Sound Waves",
                fileSize: 2048n,
                album: { artist: { name: "Echo Lines" } },
            },
        ]);
        const res = createRes();
        await getTrackRecommendations(
            { query: { artist: "Signal", title: "First" } },
            res,
        );
        expect(res.statusCode).toBe(200);
        expect(res.body.recommendations).toMatchObject([
            { artist: "Echo Art", inLibrary: false },
            { id: "recording", inLibrary: true, matchConfidence: 72 },
            { artist: "Signal", inLibrary: false },
        ]);
    });

    it("returns 400 for missing seed track without artist/title fallback in /tracks", async () => {
        mockTrackFindUnique.mockResolvedValue(null);
        const req = { query: { seedTrackId: "missing" } } as any;
        const res = createRes();

        await getTrackRecommendations(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Could not resolve seed artist and title",
        });
    });

    it("falls back to title matching when artist-matched candidates are missing", async () => {
        mockTrackFindUnique.mockResolvedValue({
            id: "seed-track",
            title: "Seed Song",
            album: {
                title: "Seed Album",
                artist: { name: "Seed Artist" },
            },
        });
        mockLastfmSimilarTracks.mockResolvedValue([
            {
                name: "Completely Different Title",
                artist: "Totally Different Artist",
                match: "1.2",
                url: "https://last.fm/match",
            },
        ]);
        mockTrackFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
            {
                id: "track-1",
                title: "Unrelated Library Track",
                album: {
                    title: "Library Album",
                    artist: { name: "Other Library Artist" },
                },
            },
        ]);

        const req = { query: { seedTrackId: "seed-track" } } as any;
        const res = createRes();
        await getTrackRecommendations(req, res);

        expect(mockTrackFindMany).toHaveBeenCalledTimes(2);
        expect(res.statusCode).toBe(200);
        expect(res.body.recommendations).toHaveLength(1);
        expect(res.body.recommendations[0]).toEqual(
            expect.objectContaining({
                title: "Completely Different Title",
                artist: "Totally Different Artist",
                inLibrary: false,
                similarity: 1,
            }),
        );
    });
});
