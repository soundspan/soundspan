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
        play: {
            findMany: jest.fn(),
        },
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
        trackTidal: { groupBy: jest.fn() },
        trackYtMusic: { groupBy: jest.fn() },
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

jest.mock("../../utils/redis", () => ({
    redisClient: {
        mGet: jest.fn(),
    },
}));

const mockLoadTasteHints = jest.fn();
jest.mock("../../services/listenerTaste/tasteHints", () => ({
    loadTasteHints: (...args: unknown[]) => mockLoadTasteHints(...args),
}));

import router from "../recommendations";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { lastFmService } from "../../services/lastfm";
import { redisClient } from "../../utils/redis";
import { createMockJsonResponse } from "./helpers/mockJsonResponse";

const mockPlayFindMany = prisma.play.findMany as jest.Mock;
const mockSimilarArtistFindMany = prisma.similarArtist.findMany as jest.Mock;
const mockOwnedAlbumFindMany = prisma.ownedAlbum.findMany as jest.Mock;
const mockAlbumGroupBy = prisma.album.groupBy as jest.Mock;
const mockAlbumFindMany = prisma.album.findMany as jest.Mock;
const mockAlbumFindUnique = prisma.album.findUnique as jest.Mock;
const mockTidalGroupBy = prisma.trackTidal.groupBy as jest.Mock;
const mockYtMusicGroupBy = prisma.trackYtMusic.groupBy as jest.Mock;
const mockArtistFindUnique = prisma.artist.findUnique as jest.Mock;
const mockArtistFindMany = prisma.artist.findMany as jest.Mock;
const mockTrackFindUnique = prisma.track.findUnique as jest.Mock;
const mockTrackFindMany = prisma.track.findMany as jest.Mock;
const mockLastfmSimilarTracks = lastFmService.getSimilarTracks as jest.Mock;
const mockRedisMGet = redisClient.mGet as jest.Mock;

function getGetHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) => entry.route?.path === path && entry.route?.methods?.get,
    );
    if (!layer) throw new Error(`GET route not found: ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

const createRes = createMockJsonResponse;

describe("recommendations routes runtime", () => {
    const getForYou = getGetHandler("/for-you");
    const getRecommendations = getGetHandler("/");
    const getAlbumRecommendations = getGetHandler("/albums");
    const getTrackRecommendations = getGetHandler("/tracks");

    beforeEach(() => {
        jest.clearAllMocks();

        mockPlayFindMany.mockResolvedValue([]);
        mockTidalGroupBy.mockResolvedValue([]);
        mockYtMusicGroupBy.mockResolvedValue([]);
        mockLoadTasteHints.mockResolvedValue({
            artistIds: [],
            genres: [],
            weight: 1,
        });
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
        mockRedisMGet.mockResolvedValue([]);
    });

    it("returns empty for-you recommendations when user has no history", async () => {
        mockPlayFindMany.mockResolvedValue([]);

        const req = { user: { id: "u1" }, query: {} } as any;
        const res = createRes();
        await getForYou(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ artists: [] });
        expect(mockSimilarArtistFindMany).not.toHaveBeenCalled();
    });

    it("builds for-you recommendations with dedupe, ownership filtering, and cache fallback", async () => {
        mockPlayFindMany.mockResolvedValue([
            {
                track: { album: { artist: { id: "a1", name: "Seed One" } } },
            },
            {
                track: { album: { artist: { id: "a1", name: "Seed One" } } },
            },
            {
                track: { album: { artist: { id: "a2", name: "Seed Two" } } },
            },
        ]);

        mockSimilarArtistFindMany
            .mockResolvedValueOnce([
                {
                    toArtist: {
                        id: "r1",
                        mbid: "mbid-r1",
                        name: "Rec One",
                        heroUrl: null,
                    },
                },
                {
                    toArtist: {
                        id: "r2",
                        mbid: "mbid-r2",
                        name: "Rec Two",
                        heroUrl: "native:artists/r2.jpg",
                    },
                },
            ])
            .mockResolvedValueOnce([
                {
                    toArtist: {
                        id: "r1",
                        mbid: "mbid-r1",
                        name: "Rec One",
                        heroUrl: null,
                    },
                },
                {
                    toArtist: {
                        id: "r3",
                        mbid: "mbid-r3",
                        name: "Rec Three",
                        heroUrl: null,
                    },
                },
            ]);

        mockOwnedAlbumFindMany.mockResolvedValue([{ artistId: "r2" }]);
        mockAlbumGroupBy.mockResolvedValue([
            { artistId: "r1", _count: { rgMbid: 5 } },
            { artistId: "r3", _count: { rgMbid: 1 } },
        ]);
        mockRedisMGet.mockResolvedValue([
            "native:artists/r1-cache.jpg",
            "NOT_FOUND",
        ]);

        const req = { user: { id: "u1" }, query: { limit: "10" } } as any;
        const res = createRes();
        await getForYou(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.artists).toHaveLength(2);
        expect(res.body.artists[0]).toEqual(
            expect.objectContaining({
                id: "r1",
                coverArt: "native:artists/r1-cache.jpg",
                albumCount: 5,
            }),
        );
        expect(res.body.artists[1]).toEqual(
            expect.objectContaining({
                id: "r3",
                coverArt: null,
                albumCount: 1,
            }),
        );
        expect(mockRedisMGet).toHaveBeenCalledWith(["hero:r1", "hero:r3"]);
    });

    describe("for-you seeds", () => {
        const playsOf = (...ids: string[]) =>
            ids.map((id) => ({ track: { album: { artist: { id } } } }));
        const seedsFor = async (
            plays: ReturnType<typeof playsOf>,
            weight: number,
        ) => {
            mockPlayFindMany.mockResolvedValue(plays);
            mockLoadTasteHints.mockResolvedValue({
                artistIds: ["saved-1", "played-1", "saved-2", "saved-3"],
                genres: [],
                weight,
            });
            const req = { user: { id: "u1" }, query: {} } as any;
            await getForYou(req, createRes());
            return mockSimilarArtistFindMany.mock.calls.map(
                ([query]) => query.where.fromArtistId,
            );
        };

        it("fills missing seeds with saved artists behind played ones", async () => {
            const plays = playsOf("played-2", "played-1", "played-1");
            expect(await seedsFor(plays, 0.9)).toEqual([
                "played-1",
                "played-2",
                "saved-1",
            ]);
        });

        it("starts a listener without history from saved artists", async () => {
            expect(await seedsFor([], 1)).toEqual([
                "saved-1",
                "played-1",
                "saved-2",
            ]);
        });

        it.each([
            [1, 3],
            [0.5, 2],
            [0.02, 0],
            [0, 0],
        ])(
            "at weight %d lets saved artists fill %i open seeds",
            async (weight, filled) => {
                expect(await seedsFor([], weight)).toHaveLength(filled);
            },
        );

        it("ignores saved artists once three artists are played", async () => {
            const three = playsOf("a", "b", "c", "d");
            expect(await seedsFor(three, 1)).toEqual(["a", "b", "c"]);
        });

        it("counts artists from the whole history, not only recent plays", async () => {
            mockArtistFindMany.mockResolvedValue([
                { name: "a" },
                { name: "old-1" },
                { name: "old-2" },
            ]);
            expect(await seedsFor(playsOf("a", "a"), 1)).toEqual(["a"]);
        });

        it("counts provider artists once across case and sources", async () => {
            mockArtistFindMany.mockResolvedValue([{ name: "Air" }]);
            mockTidalGroupBy.mockResolvedValue([
                { artist: "AIR" },
                { artist: "Moby" },
            ]);
            mockYtMusicGroupBy.mockResolvedValue([{ artist: "moby" }]);
            const filled = ["a", "saved-1", "played-1"];
            expect(await seedsFor(playsOf("a"), 1)).toEqual(filled);
            mockSimilarArtistFindMany.mockClear();
            mockYtMusicGroupBy.mockResolvedValue([{ artist: "Zero 7" }]);
            expect(await seedsFor(playsOf("a"), 1)).toEqual(["a"]);
        });

        it("reads past a full page of spellings of one provider artist", async () => {
            const spellings = Array.from({ length: 20 }, (_, index) => ({
                artist: `${" ".repeat(index)}Moby`,
            }));
            mockTidalGroupBy
                .mockResolvedValueOnce(spellings)
                .mockResolvedValueOnce([{ artist: "P1" }, { artist: "P2" }]);
            expect(await seedsFor(playsOf("a"), 1)).toEqual(["a"]);
        });
    });

    it("returns 500 for for-you query failures", async () => {
        mockPlayFindMany.mockRejectedValue(new Error("db fail"));
        const req = { user: { id: "u1" }, query: {} } as any;
        const res = createRes();

        await getForYou(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get recommendations" });
    });

    it("falls back to DB hero URLs when Redis fails in for-you recommendations", async () => {
        mockPlayFindMany.mockResolvedValue([
            {
                track: { album: { artist: { id: "seed-1", name: "Seed" } } },
            },
        ]);
        mockSimilarArtistFindMany.mockResolvedValue([
            {
                toArtist: {
                    id: "r1",
                    mbid: "mbid-r1",
                    name: "Rec Hero",
                    heroUrl: null,
                },
            },
        ]);
        mockOwnedAlbumFindMany.mockResolvedValue([]);
        mockAlbumGroupBy.mockResolvedValue([
            { artistId: "r1", _count: { rgMbid: 2 } },
        ]);
        mockRedisMGet.mockRejectedValue(new Error("redis down"));

        const req = { user: { id: "u1" }, query: { limit: "5" } } as any;
        const res = createRes();

        await getForYou(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.artists).toHaveLength(1);
        expect(res.body.artists[0]).toEqual(
            expect.objectContaining({
                id: "r1",
                coverArt: null,
                albumCount: 2,
            }),
        );
        expect(mockRedisMGet).toHaveBeenCalledWith(["hero:r1"]);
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
