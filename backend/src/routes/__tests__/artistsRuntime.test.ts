import { Request, Response } from "express";

jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (_req: Request, _res: Response, next: () => void) =>
        next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(() => ({
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        })),
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        userSettings: { findUnique: jest.fn() },
    },
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService: {
        search: jest.fn(),
        getStreamProxy: jest.fn(),
    },
}));

const deezerService = {
    getTrackPreview: jest.fn(),
};

jest.mock("../../services/deezer", () => ({
    deezerService,
}));

const musicBrainzService = {
    searchArtist: jest.fn(),
    getArtist: jest.fn(),
    getReleaseGroups: jest.fn(),
    getReleaseGroup: jest.fn(),
    getRelease: jest.fn(),
};

jest.mock("../../services/musicbrainz", () => ({
    musicBrainzService,
}));

const lastFmService = {
    getArtistInfo: jest.fn(),
    getArtistTopTracks: jest.fn(),
    getAlbumInfo: jest.fn(),
};

jest.mock("../../services/lastfm", () => ({
    lastFmService,
}));
jest.mock("../../services/musicData/topMusic", () => {
    const { lastFmService } = jest.requireMock("../../services/lastfm");
    return { getArtistTopSongs: lastFmService.getArtistTopTracks };
});

const mockFindArtistGenres = jest.fn(
    async (_name: string, _mbid: string | null): Promise<string[]> => [],
);
jest.mock("../../services/musicData/genres", () => ({
    findArtistGenres: mockFindArtistGenres,
}));
const mockFindArtistSummary = jest.fn(async (): Promise<string | null> => null);
jest.mock("../../services/musicData/artistSummary", () => ({
    findArtistSummary: mockFindArtistSummary,
}));
const mockGetSimilarArtists = jest.fn();
jest.mock("../../services/musicData/similarArtists", () => ({
    getSimilarArtists: mockGetSimilarArtists,
}));

const mockResolveArtistImage = jest.fn();
jest.mock("../../services/metadata/artistImageResolver", () => ({
    resolveArtistImage: mockResolveArtistImage,
}));

const mockResolveAlbumCover = jest.fn();
jest.mock("../../services/metadata/albumCoverResolver", () => ({
    resolveAlbumCover: mockResolveAlbumCover,
}));

const mockPersistCatalogReleaseGroups = jest.fn();
const mockPersistCatalogTracklist = jest.fn();
const mockFindFreshCatalogReleaseGroups = jest.fn();
const mockFindFreshCatalogAlbum = jest.fn();
jest.mock("../../services/metadata/catalogPersistence", () => ({
    findFreshCatalogAlbum: mockFindFreshCatalogAlbum,
    findFreshCatalogReleaseGroups: mockFindFreshCatalogReleaseGroups,
    logCatalogPersistenceError: jest.fn(),
    persistCatalogReleaseGroups: mockPersistCatalogReleaseGroups,
    persistCatalogTracklist: mockPersistCatalogTracklist,
}));

const redisClient = {
    get: jest.fn(),
    set: jest.fn(),
    setEx: jest.fn(),
};

jest.mock("../../utils/redis", () => ({
    redisClient,
}));

import router from "../artists";
import { logger } from "../../utils/logger";
import { ytMusicService } from "../../services/youtubeMusic";

const mockLoggerError = logger.error as jest.Mock;

const mockYtSearch = ytMusicService.search as jest.Mock;
const mockGetTrackPreview = deezerService.getTrackPreview as jest.Mock;

const mockSearchArtist = musicBrainzService.searchArtist as jest.Mock;
const mockGetArtist = musicBrainzService.getArtist as jest.Mock;
const mockGetReleaseGroups = musicBrainzService.getReleaseGroups as jest.Mock;
const mockGetReleaseGroup = musicBrainzService.getReleaseGroup as jest.Mock;
const mockGetRelease = musicBrainzService.getRelease as jest.Mock;

const mockGetArtistInfo = lastFmService.getArtistInfo as jest.Mock;
const mockGetArtistTopTracks = lastFmService.getArtistTopTracks as jest.Mock;
const mockGetAlbumInfo = lastFmService.getAlbumInfo as jest.Mock;

const mockRedisGet = redisClient.get as jest.Mock;
const mockRedisSetEx = redisClient.setEx as jest.Mock;

const fetchMock = jest.fn();
const originalFetch = (global as any).fetch;

function getGetHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) => entry.route?.path === path && entry.route?.methods?.get,
    );

    if (!layer) {
        throw new Error(`GET route not found: ${path}`);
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

describe("artists routes runtime", () => {
    const getPreview = getGetHandler("/preview/:artistName/:trackTitle");
    const getDiscover = getGetHandler("/discover/:nameOrMbid");
    const getAlbum = getGetHandler("/album/:mbid");

    beforeAll(() => {
        (global as any).fetch = fetchMock;
    });

    afterAll(() => {
        (global as any).fetch = originalFetch;
    });

    beforeEach(() => {
        jest.clearAllMocks();

        mockGetSystemSettings.mockResolvedValue({ ytMusicEnabled: true });
        mockYtSearch.mockResolvedValue({ results: [], total: 0 });
        mockGetTrackPreview.mockResolvedValue(null);
        mockResolveAlbumCover.mockResolvedValue(null);
        mockPersistCatalogReleaseGroups.mockResolvedValue(undefined);
        mockPersistCatalogTracklist.mockResolvedValue(undefined);
        mockFindFreshCatalogReleaseGroups.mockResolvedValue(null);
        mockFindFreshCatalogAlbum.mockResolvedValue(null);

        mockSearchArtist.mockResolvedValue([]);
        mockGetArtist.mockResolvedValue(null);
        mockGetReleaseGroups.mockResolvedValue([]);
        mockGetReleaseGroup.mockResolvedValue(null);
        mockGetRelease.mockResolvedValue(null);

        mockGetArtistInfo.mockResolvedValue({
            bio: null,
            image: [],
            stats: { listeners: "0", playcount: "0" },
            tags: { tag: [] },
            similar: { artist: [] },
        });
        mockGetArtistTopTracks.mockResolvedValue([]);
        mockGetAlbumInfo.mockResolvedValue(null);
        mockResolveArtistImage.mockResolvedValue(null);

        mockRedisGet.mockResolvedValue(null);
        mockRedisSetEx.mockResolvedValue("OK");

        fetchMock.mockResolvedValue({ ok: true });
    });

    it("returns videoId for /preview when YT Music search finds a match", async () => {
        mockYtSearch.mockResolvedValueOnce({
            results: [{ videoId: "dQw4w9WgXcQ", title: "Back In Black" }],
            total: 1,
        });

        const req = {
            params: {
                artistName: "AC/DC",
                trackTitle: "Back In Black",
            },
        } as any;
        const res = createRes();

        await getPreview(req, res);

        expect(mockYtSearch).toHaveBeenCalledWith(
            "__public__",
            "AC/DC Back In Black",
            "songs",
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ videoId: "dQw4w9WgXcQ" });
    });

    it("returns 404 for /preview when YT Music has no match", async () => {
        mockYtSearch.mockResolvedValueOnce({ results: [], total: 0 });

        const req = {
            params: {
                artistName: "No Artist",
                trackTitle: "No Track",
            },
        } as any;
        const res = createRes();

        await getPreview(req, res);

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Preview not found" });
    });

    it("returns 500 for /preview errors", async () => {
        mockYtSearch.mockRejectedValueOnce(new Error("sidecar unavailable"));

        const req = {
            params: {
                artistName: "Artist",
                trackTitle: "Track",
            },
        } as any;
        const res = createRes();

        await getPreview(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to fetch preview",
        });
        expect(mockLoggerError).toHaveBeenCalled();
    });

    it("returns cached payload for /discover cache-hit path", async () => {
        const cachedPayload = {
            mbid: "cached-mbid",
            name: "Cached Artist",
            albums: [],
            topTracks: [],
            similarArtists: [],
        };
        mockRedisGet.mockResolvedValueOnce(JSON.stringify(cachedPayload));

        const req = {
            params: { nameOrMbid: "cached-artist" },
            query: {
                includeDiscography: "false",
                includeTopTracks: "off",
                includeSimilarArtists: "0",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockRedisGet).toHaveBeenCalledWith(
            "discovery:artist:cached-artist:disc:0:top:0:sim:0",
        );
        expect(mockGetArtistInfo).not.toHaveBeenCalled();
        expect(mockSearchArtist).not.toHaveBeenCalled();
        expect(mockFindFreshCatalogReleaseGroups).not.toHaveBeenCalled();
        expect(mockFindFreshCatalogAlbum).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(cachedPayload);
    });

    it("keeps Redis ahead of persisted album reads", async () => {
        const cachedPayload = {
            id: "rg-redis",
            rgMbid: "rg-redis",
            title: "Redis Album",
            tracks: [],
        };
        mockRedisGet.mockResolvedValueOnce(JSON.stringify(cachedPayload));
        const req = {
            params: { mbid: "rg-redis" },
            query: { includeTracks: "true" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockFindFreshCatalogAlbum).not.toHaveBeenCalled();
        expect(mockGetReleaseGroup).not.toHaveBeenCalled();
        expect(res.body).toEqual(cachedPayload);
    });

    it("uses a fresh persisted discography on discovery cache miss without MusicBrainz", async () => {
        mockSearchArtist.mockResolvedValueOnce([
            { id: "artist-catalog-mbid", name: "Catalog Artist" },
        ]);
        mockFindFreshCatalogReleaseGroups.mockResolvedValueOnce([
            {
                id: "rg-catalog",
                title: "Catalog Album",
                "first-release-date": "2014",
                "primary-type": "Album",
                "secondary-types": [],
            },
        ]);

        const req = {
            params: { nameOrMbid: "Catalog Artist" },
            query: {
                includeDiscography: "true",
                includeTopTracks: "false",
                includeSimilarArtists: "false",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockFindFreshCatalogReleaseGroups).toHaveBeenCalledWith(
            "artist-catalog-mbid",
        );
        expect(mockGetReleaseGroups).not.toHaveBeenCalled();
        expect(mockPersistCatalogReleaseGroups).not.toHaveBeenCalled();
        expect(res.body.albums).toEqual([
            {
                id: "rg-catalog",
                rgMbid: "rg-catalog",
                mbid: "rg-catalog",
                title: "Catalog Album",
                type: "Album",
                year: 2014,
                releaseDate: "2014",
                coverUrl:
                    "https://coverartarchive.org/release-group/rg-catalog/front-500",
                owned: false,
            },
        ]);
    });

    it("fetches the discovery discography from MusicBrainz when persisted rows are stale", async () => {
        mockSearchArtist.mockResolvedValueOnce([
            { id: "artist-stale-mbid", name: "Stale Artist" },
        ]);
        mockGetReleaseGroups.mockResolvedValueOnce([]);

        const req = {
            params: { nameOrMbid: "Stale Artist" },
            query: {
                includeDiscography: "true",
                includeTopTracks: "false",
                includeSimilarArtists: "false",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockFindFreshCatalogReleaseGroups).toHaveBeenCalledWith(
            "artist-stale-mbid",
        );
        expect(mockGetReleaseGroups).toHaveBeenCalledWith(
            "artist-stale-mbid",
            ["album", "ep"],
            100,
            { strict: true },
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "discovery:artist:Stale Artist:disc:1:top:0:sim:0",
            24 * 60 * 60,
            expect.any(String),
        );
    });

    it.each(["artist", "albums"])("does not cache a failed %s lookup", async (step) => {
        const error = new Error("MusicBrainz unavailable");
        if (step === "artist") mockSearchArtist.mockRejectedValueOnce(error);
        else {
            mockSearchArtist.mockResolvedValueOnce([{ id: "artist-id", name: "Band" }]);
            mockGetReleaseGroups.mockRejectedValueOnce(error);
        }
        const res = createRes();
        await getDiscover(
            {
                params: { nameOrMbid: "Band" },
                query: { includeTopTracks: "0", includeSimilarArtists: "0" },
            } as any,
            res,
        );

        expect(res.body.albums).toEqual([]);
        expect(res.body.discographyComplete).toBe(false);
        expect(mockRedisSetEx).not.toHaveBeenCalled();
    });

    it("continues when /discover cache lookup fails", async () => {
        mockRedisGet.mockRejectedValueOnce(new Error("cache unavailable"));
        mockSearchArtist.mockResolvedValueOnce([
            { id: "fallback-mbid", name: "Recovery Artist" },
        ]);

        const req = {
            params: { nameOrMbid: "Recovery Artist" },
            query: {
                includeDiscography: "0",
                includeTopTracks: "0",
                includeSimilarArtists: "0",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockSearchArtist).toHaveBeenCalledWith("Recovery Artist", 1, { strict: true });
        expect(mockGetArtist).not.toHaveBeenCalled();
        expect(mockGetArtistInfo).toHaveBeenCalledWith(
            "Recovery Artist",
            "fallback-mbid",
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid: "fallback-mbid",
                name: "Recovery Artist",
                topTracks: [],
                similarArtists: [],
                albums: [],
            }),
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "discovery:artist:Recovery Artist:disc:0:top:0:sim:0",
            24 * 60 * 60,
            expect.any(String),
        );
    });

    it.each(["100% Pure", "A/B", "Earth, Wind & Fire", "Björk", "A%2FB"])(
        "preserves the Express-decoded artist name %s for /discover",
        async (routeName) => {
            mockSearchArtist.mockImplementation(async (candidate: string) =>
                candidate === routeName
                    ? [{ id: "resolved-mbid", name: routeName }]
                    : [],
            );

            const req = {
                params: { nameOrMbid: routeName },
                query: {
                    includeDiscography: "false",
                    includeTopTracks: "false",
                    includeSimilarArtists: "false",
                },
            } as any;
            const res = createRes();

            await getDiscover(req, res);

            expect(mockSearchArtist).toHaveBeenNthCalledWith(1, routeName, 1, { strict: true });
            expect(mockGetArtistInfo).toHaveBeenCalledWith(
                routeName,
                "resolved-mbid",
            );
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual(
                expect.objectContaining({
                    mbid: "resolved-mbid",
                    name: routeName,
                }),
            );
        },
    );

    it("falls back to a decoded artist name for legacy double-encoded /discover requests", async () => {
        const storedName = "Legacy / Artist";
        const legacyRouteParam = encodeURIComponent(storedName);
        mockSearchArtist.mockImplementation(async (candidate: string) =>
            candidate === storedName
                ? [{ id: "legacy-mbid", name: storedName }]
                : [],
        );

        const req = {
            params: { nameOrMbid: legacyRouteParam },
            query: {
                includeDiscography: "false",
                includeTopTracks: "false",
                includeSimilarArtists: "false",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockSearchArtist).toHaveBeenNthCalledWith(
            1,
            legacyRouteParam,
            1,
            { strict: true },
        );
        expect(mockSearchArtist).toHaveBeenNthCalledWith(2, storedName, 1, { strict: true });
        expect(mockGetArtistInfo).toHaveBeenCalledWith(
            storedName,
            "legacy-mbid",
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid: "legacy-mbid",
                name: storedName,
            }),
        );
    });

    it("prefers an exact legacy /discover match over a fuzzy raw match", async () => {
        mockSearchArtist.mockImplementation(async (candidate: string) => {
            if (candidate === "Legacy%20Artist") {
                return [{ id: "raw-fuzzy-mbid", name: "Legacy Artists" }];
            }
            if (candidate === "Legacy Artist") {
                return [{ id: "legacy-exact-mbid", name: "Legacy Artist" }];
            }
            return [];
        });

        const req = {
            params: { nameOrMbid: "Legacy%20Artist" },
            query: {
                includeDiscography: "false",
                includeTopTracks: "false",
                includeSimilarArtists: "false",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockSearchArtist.mock.calls).toEqual([
            ["Legacy%20Artist", 1, { strict: true }],
            ["Legacy Artist", 1, { strict: true }],
        ]);
        expect(mockGetArtistInfo).toHaveBeenCalledWith(
            "Legacy Artist",
            "legacy-exact-mbid",
        );
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid: "legacy-exact-mbid",
                name: "Legacy Artist",
            }),
        );
    });

    it("keeps an exact raw /discover match without trying the legacy candidate", async () => {
        mockSearchArtist.mockResolvedValueOnce([
            { id: "raw-exact-mbid", name: "a%2fb" },
        ]);

        const req = {
            params: { nameOrMbid: "A%2FB" },
            query: {
                includeDiscography: "false",
                includeTopTracks: "false",
                includeSimilarArtists: "false",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockSearchArtist).toHaveBeenCalledTimes(1);
        expect(mockSearchArtist).toHaveBeenCalledWith("A%2FB", 1, { strict: true });
        expect(mockGetArtistInfo).toHaveBeenCalledWith(
            "a%2fb",
            "raw-exact-mbid",
        );
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid: "raw-exact-mbid",
                name: "a%2fb",
            }),
        );
    });

    it("preserves the fuzzy raw /discover result when neither candidate matches exactly", async () => {
        mockSearchArtist.mockImplementation(async (candidate: string) =>
            candidate === "Legacy%20Artist"
                ? [{ id: "raw-fuzzy-mbid", name: "Legacy Artists" }]
                : [{ id: "legacy-fuzzy-mbid", name: "Legacy Artiste" }],
        );

        const req = {
            params: { nameOrMbid: "Legacy%20Artist" },
            query: {
                includeDiscography: "false",
                includeTopTracks: "false",
                includeSimilarArtists: "false",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockSearchArtist.mock.calls).toEqual([
            ["Legacy%20Artist", 1, { strict: true }],
            ["Legacy Artist", 1, { strict: true }],
        ]);
        expect(mockGetArtistInfo).toHaveBeenCalledWith(
            "Legacy Artists",
            "raw-fuzzy-mbid",
        );
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid: "raw-fuzzy-mbid",
                name: "Legacy Artists",
            }),
        );
    });

    it("returns 404 when MBID-only discover cannot resolve artist name", async () => {
        const mbid = "11111111-1111-1111-1111-111111111111";
        mockGetArtist.mockRejectedValueOnce(new Error("not found"));

        const req = {
            params: { nameOrMbid: mbid },
            query: {
                includeDiscography: "0",
                includeTopTracks: "0",
                includeSimilarArtists: "0",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockGetArtist).toHaveBeenCalledWith(mbid);
        expect(mockGetArtistInfo).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Artist not found" });
    });

    it("returns empty top tracks when /discover top tracks lookup fails", async () => {
        const mbid = "22222222-2222-2222-2222-222222222222";
        mockGetArtist.mockResolvedValueOnce({ name: "Top Tracks Fail" });
        mockGetArtistTopTracks.mockResolvedValueOnce([]);

        const req = {
            params: { nameOrMbid: mbid },
            query: {
                includeDiscography: "0",
                includeTopTracks: "1",
                includeSimilarArtists: "0",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockGetArtist).toHaveBeenCalledWith(mbid);
        expect(mockGetArtistTopTracks).toHaveBeenCalledWith(
            mbid,
            "Top Tracks Fail",
            10,
        );
        expect(res.statusCode).toBe(200);
        expect(res.body.topTracks).toEqual([]);
        // An empty list can stem from an outage, so it is soon tried again.
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            expect.any(String),
            10 * 60,
            expect.any(String),
        );
    });

    it("takes genres and a biography from other services without Last.fm", async () => {
        const mbid = "22222222-2222-2222-2222-222222222222";
        mockGetArtist.mockResolvedValueOnce({ name: "Air" });
        mockGetArtistInfo.mockResolvedValueOnce(null);
        mockFindArtistGenres.mockResolvedValueOnce([
            "downtempo",
            "b",
            "c",
            "d",
            "e",
            "f",
        ]);
        mockFindArtistSummary.mockResolvedValueOnce("A French duo.");
        const res = createRes();

        await getDiscover(
            {
                params: { nameOrMbid: mbid },
                query: {
                    includeDiscography: "0",
                    includeTopTracks: "0",
                    includeSimilarArtists: "0",
                },
            } as any,
            res,
        );

        expect(mockFindArtistGenres).toHaveBeenCalledWith("Air", mbid);
        expect(res.body).toMatchObject({
            bio: "A French duo.",
            genres: ["downtempo", "b", "c", "d", "e"],
        });
    });

    it("builds /discover payload with query parsing, bio filtering, image fallbacks, and cache write", async () => {
        mockSearchArtist.mockResolvedValueOnce([
            { id: "artist-mbid-1", name: "Resolved Artist" },
        ]);

        mockGetArtistInfo.mockResolvedValueOnce({
            bio: {
                summary:
                    "There are multiple artists with the name Resolved Artist.",
            },
            image: [
                {
                    size: "large",
                    " #text": "https://last.fm/images/resolved-artist.jpg",
                },
            ],
            stats: {
                listeners: "1234",
                playcount: "5678",
            },
            tags: {
                tag: [{ name: "alt-rock" }, { name: "indie" }],
            },
            similar: {
                artist: [
                    {
                        name: "Similar One",
                        mbid: "sim-1",
                        url: "https://last.fm/sim-1",
                        image: [
                            {
                                size: "large",
                                " #text": "https://last.fm/images/sim-1.jpg",
                            },
                        ],
                    },
                    {
                        name: "Similar Two",
                        mbid: "",
                        url: "https://last.fm/sim-2",
                        image: [
                            {
                                size: "large",
                                " #text": "https://last.fm/images/sim-2.jpg",
                            },
                        ],
                    },
                ],
            },
            url: "https://last.fm/resolved-artist",
        });

        mockGetArtistTopTracks.mockResolvedValueOnce([
            {
                name: "Hit Song",
                playcount: "42",
                listeners: "10",
                duration: "250",
                url: "https://last.fm/track/hit-song",
                album: { "#text": "Hit Album" },
            },
        ]);

        mockResolveArtistImage.mockImplementation(async ({ artistName }) => {
            const images: Record<string, { url: string; source: string }> = {
                "Resolved Artist": {
                    url: "https://last.fm/images/resolved-artist.jpg",
                    source: "lastfm",
                },
                "Similar One": {
                    url: "https://last.fm/images/sim-1.jpg",
                    source: "lastfm",
                },
                "Similar Two": {
                    url: "https://deezer/images/sim-2.jpg",
                    source: "deezer",
                },
            };
            return images[artistName] ?? null;
        });

        mockGetReleaseGroups.mockResolvedValueOnce([
            {
                id: "rg-older",
                title: "Older Album",
                "primary-type": "Album",
                "secondary-types": [],
                "first-release-date": "2000-03-01",
            },
            {
                id: "rg-live",
                title: "Live Album",
                "primary-type": "Album",
                "secondary-types": ["Live"],
                "first-release-date": "2001-01-01",
            },
            {
                id: "rg-newer",
                title: "Newer EP",
                "primary-type": "EP",
                "secondary-types": [],
                "first-release-date": "2012-10-20",
            },
        ]);

        mockResolveAlbumCover
            .mockResolvedValueOnce({
                url: "https://deezer/covers/older.jpg",
                source: "deezer",
            })
            .mockResolvedValueOnce(null);

        const req = {
            params: { nameOrMbid: "The Artist" },
            query: {
                includeDiscography: "yes",
                includeTopTracks: "1",
                includeSimilarArtists: "on",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockSearchArtist).toHaveBeenCalledWith("The Artist", 1, { strict: true });
        expect(mockGetArtistTopTracks).toHaveBeenCalledWith(
            "artist-mbid-1",
            "Resolved Artist",
            10,
        );
        expect(mockGetReleaseGroups).toHaveBeenCalledWith(
            "artist-mbid-1",
            ["album", "ep"],
            100,
            { strict: true },
        );
        expect(mockPersistCatalogReleaseGroups).toHaveBeenCalledWith({
            artistMbid: "artist-mbid-1",
            releaseGroups: [
                expect.objectContaining({ id: "rg-older" }),
                expect.objectContaining({ id: "rg-live" }),
                expect.objectContaining({ id: "rg-newer" }),
            ],
        });
        expect(mockResolveAlbumCover).toHaveBeenCalledWith({
            artistName: "Resolved Artist",
            albumTitle: "Older Album",
            rgMbid: "rg-older",
        });
        expect(mockResolveAlbumCover).toHaveBeenCalledWith({
            artistName: "Resolved Artist",
            albumTitle: "Newer EP",
            rgMbid: "rg-newer",
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockResolveArtistImage).toHaveBeenCalledWith({
            artistName: "Resolved Artist",
            mbid: "artist-mbid-1",
        });
        expect(mockResolveArtistImage).toHaveBeenCalledWith({
            artistName: "Similar One",
            mbid: "sim-1",
        });
        expect(mockResolveArtistImage).toHaveBeenCalledWith({
            artistName: "Similar Two",
            mbid: null,
        });

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid: "artist-mbid-1",
                name: "Resolved Artist",
                bio: null,
                summary: null,
                image: "https://last.fm/images/resolved-artist.jpg",
                tags: ["alt-rock", "indie"],
                genres: ["alt-rock", "indie"],
                listeners: 1234,
                playcount: 5678,
            }),
        );

        expect(res.body.topTracks).toEqual([
            expect.objectContaining({
                id: "lastfm-artist-mbid-1-Hit Song",
                title: "Hit Song",
                playCount: 42,
                listeners: 10,
                duration: 250,
            }),
        ]);

        expect(res.body.albums).toHaveLength(2);
        expect(res.body.albums[0]).toEqual(
            expect.objectContaining({
                rgMbid: "rg-newer",
                year: 2012,
                owned: false,
            }),
        );

        const olderAlbum = res.body.albums.find(
            (album: any) => album.rgMbid === "rg-older",
        );
        expect(olderAlbum).toEqual(
            expect.objectContaining({
                coverUrl: "https://deezer/covers/older.jpg",
                year: 2000,
            }),
        );

        expect(res.body.similarArtists).toEqual([
            expect.objectContaining({
                name: "Similar One",
                image: "https://last.fm/images/sim-1.jpg",
            }),
            expect.objectContaining({
                name: "Similar Two",
                image: "https://deezer/images/sim-2.jpg",
            }),
        ]);

        expect(mockRedisSetEx).toHaveBeenCalledTimes(1);
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "discovery:artist:The Artist:disc:1:top:1:sim:1",
            24 * 60 * 60,
            expect.any(String),
        );

        const cachedJson = mockRedisSetEx.mock.calls[0][2] as string;
        expect(JSON.parse(cachedJson)).toEqual(
            expect.objectContaining({
                name: "Resolved Artist",
                bio: null,
            }),
        );
    });

    it.each([
        [[{ name: "Moby", match: 1, url: "u" }], 24 * 60 * 60],
        [[], 10 * 60],
    ])(
        "asks other services for similar artists without Last.fm: %j",
        async (similar, ttl) => {
            const mbid = "11111111-1111-1111-1111-111111111111";
            mockGetArtist.mockResolvedValueOnce({ name: "Air" });
            mockGetArtistInfo.mockResolvedValueOnce(null);
            mockGetSimilarArtists.mockResolvedValueOnce(similar);
            const res = createRes();

            await getDiscover(
                {
                    params: { nameOrMbid: mbid },
                    query: { includeDiscography: "0", includeTopTracks: "0" },
                } as any,
                res,
            );

            expect(mockGetSimilarArtists).toHaveBeenCalledWith(mbid, "Air", 10);
            expect(
                res.body.similarArtists.map(({ name }: any) => name),
            ).toEqual(similar.map(({ name }) => name));
            expect(mockRedisSetEx).toHaveBeenCalledWith(
                expect.any(String),
                ttl,
                expect.any(String),
            );
        },
    );

    it("parses false-like /discover include flags and skips optional sections", async () => {
        const mbid = "11111111-1111-1111-1111-111111111111";
        mockGetArtist.mockResolvedValueOnce({ name: "MBID Artist" });

        mockGetArtistInfo.mockResolvedValueOnce({
            bio: { summary: "Regular biography." },
            stats: { listeners: "9", playcount: "12" },
            tags: { tag: [{ name: "electronic" }] },
            similar: { artist: [{ name: "Should Not Render" }] },
        });

        const req = {
            params: { nameOrMbid: mbid },
            query: {
                includeDiscography: "0",
                includeTopTracks: "no",
                includeSimilarArtists: "off",
            },
        } as any;
        const res = createRes();

        await getDiscover(req, res);

        expect(mockRedisGet).toHaveBeenCalledWith(
            `discovery:artist:${mbid}:disc:0:top:0:sim:0`,
        );
        expect(mockSearchArtist).not.toHaveBeenCalled();
        expect(mockGetArtist).toHaveBeenCalledWith(mbid);
        expect(mockGetArtistTopTracks).not.toHaveBeenCalled();
        expect(mockGetReleaseGroups).not.toHaveBeenCalled();

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                mbid,
                name: "MBID Artist",
                albums: [],
                topTracks: [],
                similarArtists: [],
            }),
        );

        expect(mockRedisSetEx).toHaveBeenCalledWith(
            `discovery:artist:${mbid}:disc:0:top:0:sim:0`,
            24 * 60 * 60,
            expect.any(String),
        );
    });

    it("serves a fresh persisted album tracklist without MusicBrainz", async () => {
        mockFindFreshCatalogAlbum.mockResolvedValueOnce({
            id: "album-catalog",
            rgMbid: "rg-catalog",
            title: "Catalog Album",
            year: 2015,
            primaryType: "Album",
            artist: {
                id: "artist-catalog",
                mbid: "artist-catalog-mbid",
                name: "Catalog Artist",
            },
            tracks: [
                {
                    id: "catalog-track-1",
                    recordingMbid: "recording-1",
                    title: "Catalog Song",
                    trackNo: 1,
                    discNo: 1,
                    duration: 181,
                },
            ],
        });
        mockGetAlbumInfo.mockResolvedValueOnce({
            wiki: { summary: "Catalog album summary" },
            tags: { tag: [{ name: "ambient" }] },
        });

        const req = {
            params: { mbid: "rg-catalog" },
            query: { includeTracks: "true" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockFindFreshCatalogAlbum).toHaveBeenCalledWith("rg-catalog");
        expect(mockGetReleaseGroup).not.toHaveBeenCalled();
        expect(mockGetRelease).not.toHaveBeenCalled();
        expect(mockPersistCatalogTracklist).not.toHaveBeenCalled();
        expect(res.body).toEqual({
            id: "rg-catalog",
            rgMbid: "rg-catalog",
            mbid: "rg-catalog",
            releaseMbid: null,
            title: "Catalog Album",
            artist: {
                name: "Catalog Artist",
                id: "artist-catalog-mbid",
                mbid: "artist-catalog-mbid",
            },
            year: 2015,
            type: "Album",
            coverUrl:
                "https://coverartarchive.org/release-group/rg-catalog/front-500",
            coverArt:
                "https://coverartarchive.org/release-group/rg-catalog/front-500",
            bio: "Catalog album summary",
            tags: ["ambient"],
            tracks: [
                {
                    id: "mb-rg-catalog-recording-1",
                    title: "Catalog Song",
                    trackNo: 1,
                    discNo: 1,
                    duration: 181,
                    artist: { name: "Catalog Artist" },
                },
            ],
            similarAlbums: [],
            owned: false,
            source: "discovery",
        });
    });

    it("builds /album payload via release-group path with includeTracks=true", async () => {
        mockGetReleaseGroup.mockResolvedValueOnce({
            id: "rg-123",
            title: "Release Group Album",
            "primary-type": "Album",
            "first-release-date": "2015-08-01",
            "artist-credit": [
                {
                    name: "RG Artist",
                    artist: { id: "artist-123" },
                },
            ],
            releases: [{ id: "release-1" }],
        });

        mockGetRelease.mockResolvedValueOnce({
            id: "release-1",
            media: [
                {
                    position: 1,
                    tracks: [
                        {
                            id: "track-1",
                            title: "Song One",
                            position: 1,
                            length: 181000,
                        },
                    ],
                },
                {
                    position: 2,
                    tracks: [
                        {
                            id: "track-2",
                            title: "Song Two",
                            position: 3,
                            length: 202000,
                        },
                    ],
                },
            ],
        });

        mockGetAlbumInfo.mockResolvedValueOnce({
            wiki: { summary: "Album wiki summary" },
            tags: { tag: { name: "electronic" } },
        });

        mockResolveAlbumCover.mockResolvedValueOnce({
            url: "https://deezer/covers/rg-123.jpg",
            source: "deezer",
        });

        const req = {
            params: { mbid: "rg-123" },
            query: { includeTracks: "true" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockGetReleaseGroup).toHaveBeenCalledWith("rg-123");
        expect(mockGetRelease).toHaveBeenCalledWith("release-1");
        expect(mockResolveAlbumCover).toHaveBeenCalledWith({
            artistName: "RG Artist",
            albumTitle: "Release Group Album",
            rgMbid: "rg-123",
        });
        expect(fetchMock).not.toHaveBeenCalled();

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "rg-123",
                rgMbid: "rg-123",
                mbid: "rg-123",
                releaseMbid: null,
                title: "Release Group Album",
                year: 2015,
                type: "Album",
                coverUrl: "https://deezer/covers/rg-123.jpg",
                coverArt: "https://deezer/covers/rg-123.jpg",
                bio: "Album wiki summary",
                tags: ["electronic"],
            }),
        );

        expect(res.body.tracks).toEqual([
            expect.objectContaining({
                title: "Song One",
                trackNo: 1,
                discNo: 1,
                duration: 181,
            }),
            expect.objectContaining({
                title: "Song Two",
                trackNo: 3,
                discNo: 2,
                duration: 202,
            }),
        ]);
        expect(mockPersistCatalogTracklist).toHaveBeenCalledWith({
            rgMbid: "rg-123",
            tracks: [
                {
                    recordingMbid: "track-1",
                    title: "Song One",
                    trackNo: 1,
                    discNo: 1,
                    duration: 181,
                },
                {
                    recordingMbid: "track-2",
                    title: "Song Two",
                    trackNo: 3,
                    discNo: 2,
                    duration: 202,
                },
            ],
        });

        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "discovery:album:rg-123:tracks:1",
            24 * 60 * 60,
            expect.any(String),
        );
    });

    it("falls back to release lookup for /album and honors includeTracks=false", async () => {
        mockGetReleaseGroup
            .mockRejectedValueOnce({ response: { status: 404 } })
            .mockResolvedValueOnce({
                id: "rg-fallback-9",
                title: "Fallback Album",
                "primary-type": "EP",
                "first-release-date": "2018-04-10",
                "artist-credit": [
                    {
                        name: "Fallback Artist",
                        artist: { id: "artist-fallback" },
                    },
                ],
            });

        mockGetRelease.mockResolvedValueOnce({
            id: "release-mbid-9",
            title: "Fallback Album",
            date: "2019-01-01",
            "release-group": { id: "rg-fallback-9" },
            "artist-credit": [
                {
                    name: "Fallback Artist",
                    artist: { id: "artist-fallback" },
                },
            ],
            media: [
                {
                    position: 1,
                    tracks: [
                        {
                            id: "ignored-track",
                            title: "Should Not Be Included",
                            position: 1,
                            length: 1000,
                        },
                    ],
                },
            ],
        });

        const req = {
            params: { mbid: "release-mbid-9" },
            query: { includeTracks: "off" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockGetReleaseGroup).toHaveBeenCalledTimes(2);
        expect(mockGetRelease).toHaveBeenCalledTimes(1);
        expect(mockGetRelease).toHaveBeenCalledWith("release-mbid-9");

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "rg-fallback-9",
                rgMbid: "rg-fallback-9",
                mbid: "release-mbid-9",
                releaseMbid: "release-mbid-9",
                type: "EP",
                coverUrl:
                    "https://coverartarchive.org/release/release-mbid-9/front-500",
            }),
        );
        expect(res.body.tracks).toEqual([]);

        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "discovery:album:release-mbid-9:tracks:0",
            24 * 60 * 60,
            expect.any(String),
        );
    });

    it("returns 500 for /album errors", async () => {
        mockGetReleaseGroup.mockRejectedValueOnce(
            new Error("musicbrainz timeout"),
        );

        const req = {
            params: { mbid: "bad-mbid" },
            query: {},
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to fetch album details",
        });
        expect(mockLoggerError).toHaveBeenCalled();
    });

    it("returns 404 for /album when neither release group nor release exists", async () => {
        mockGetReleaseGroup.mockResolvedValueOnce(null);

        const req = {
            params: { mbid: "unknown-mbid" },
            query: { includeTracks: "1" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockGetReleaseGroup).toHaveBeenCalledWith("unknown-mbid");
        expect(mockGetRelease).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Album not found" });
    });

    it("continues when selected release lookup fails while building /album tracks", async () => {
        mockGetReleaseGroup.mockResolvedValueOnce({
            id: "rg-album-fail",
            title: "Release Group with Missing Release Tracks",
            "primary-type": "Album",
            "first-release-date": "2010-01-01",
            "artist-credit": [
                { name: "Fail Artist", artist: { id: "artist-fail" } },
            ],
            releases: [{ id: "release-bad-tracks" }],
        });
        mockGetRelease.mockRejectedValueOnce(
            new Error("release tracks failed"),
        );
        const req = {
            params: { mbid: "rg-album-fail" },
            query: { includeTracks: "1" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockGetReleaseGroup).toHaveBeenCalledWith("rg-album-fail");
        expect(mockGetRelease).toHaveBeenCalledWith("release-bad-tracks");
        expect(res.statusCode).toBe(200);
        expect(res.body.tracks).toEqual([]);
        expect(res.body.coverUrl).toBe(
            "https://coverartarchive.org/release-group/rg-album-fail/front-500",
        );
    });

    it("falls back to the Cover Art Archive URL when resolution misses", async () => {
        mockGetReleaseGroup.mockResolvedValueOnce({
            id: "rg-cover-fallback",
            title: "Cover Fallback Album",
            "primary-type": "Album",
            "first-release-date": "2015-05-05",
            "artist-credit": [
                { name: "Fallback Artist", artist: { id: "artist-fallback" } },
            ],
        });
        mockResolveAlbumCover.mockResolvedValueOnce(null);

        const req = {
            params: { mbid: "rg-cover-fallback" },
            query: { includeTracks: "0" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(mockResolveAlbumCover).toHaveBeenCalledWith({
            artistName: "Fallback Artist",
            albumTitle: "Cover Fallback Album",
            rgMbid: "rg-cover-fallback",
        });
        expect(res.statusCode).toBe(200);
        expect(res.body.coverUrl).toBe(
            "https://coverartarchive.org/release-group/rg-cover-fallback/front-500",
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "discovery:album:rg-cover-fallback:tracks:0",
            24 * 60 * 60,
            expect.any(String),
        );
    });

    it("still returns /album when discovery cache write fails", async () => {
        mockRedisSetEx.mockRejectedValueOnce(new Error("cache unavailable"));
        mockGetReleaseGroup.mockResolvedValueOnce({
            id: "rg-cache-fail",
            title: "Cached Album",
            "primary-type": "EP",
            "first-release-date": "2020-02-02",
            "artist-credit": [
                { name: "Cache Artist", artist: { id: "artist-cache" } },
            ],
        });
        const req = {
            params: { mbid: "rg-cache-fail" },
            query: { includeTracks: "0" },
        } as any;
        const res = createRes();

        await getAlbum(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "rg-cache-fail",
                title: "Cached Album",
            }),
        );
    });
});
