import crypto from "node:crypto";
import * as cacheHelpers from "../../services/cacheHelpers";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";

const AUTH_HEADER = "x-test-auth";
const AUTH_VALUE = "ok";
const SIDECAR_DETAIL = "SIDECAR-INTERNAL-DETAIL";

jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (req: Request, res: Response, next: NextFunction) => {
        if (req.header(AUTH_HEADER) !== AUTH_VALUE) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        req.user = {
            id: "user-1",
            username: "tester",
            role: "user",
        };
        next();
    },
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn().mockReturnThis(),
    },
}));

jest.mock("../../services/spotify", () => ({
    spotifyService: {
        parseUrl: jest.fn(),
    },
}));

jest.mock("../../services/deezer", () => ({
    deezerService: {
        parseUrl: jest.fn(),
    },
}));

jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService: {
        getCharts: jest.fn(),
        getMoodCategories: jest.fn(),
        getHome: jest.fn(),
        getMoodPlaylists: jest.fn(),
        getBrowsePlaylist: jest.fn(),
        getBrowseAlbum: jest.fn(),
        getLibraryPlaylists: jest.fn(),
        getAuthStatus: jest.fn(async () => ({ authenticated: true })),
    },
}));

jest.mock("../../services/tidalStreaming", () => ({
    tidalStreamingService: {
        isEnabled: jest.fn(),
        isAvailable: jest.fn(),
    },
}));

jest.mock("../../services/browseImageCache", () => ({
    getBrowseImageCacheRoot: () => "/tmp",
    browseImageCacheKey: jest.fn(() => "browse-image-cache-key"),
    getBrowseImageFromCache: jest.fn(() => null),
    fetchAndCacheBrowseImage: jest.fn(async () => null),
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../services/tidalCredentials", () => ({
    openTidalListener: async (userId: string) => userId,
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

jest.mock("../../config", () => ({
    config: { ytmusicRegion: "US", nodeEnv: "test" },
}));
const mockFindLink = jest.fn();
jest.mock("../../utils/db", () => ({
    prisma: {
        userSettings: {
            findUnique: (...args: unknown[]) => mockFindLink(...args),
        },
    },
}));
jest.mock("../../utils/encryption", () => ({
    decrypt: jest.fn(() => JSON.stringify({ access_token: "fixture" })),
}));

import { ytMusicService } from "../../services/youtubeMusic";
import { logger } from "../../utils/logger";
import { decrypt } from "../../utils/encryption";
import router, { _resetYtBrowseCache } from "../browse";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/browse", router);

describe("browse ytmusic routes integration", () => {
    const mockGetCharts = ytMusicService.getCharts as jest.Mock;
    const mockGetMoodCategories = ytMusicService.getMoodCategories as jest.Mock;
    const mockGetHome = ytMusicService.getHome as jest.Mock;
    const mockGetMoodPlaylists = ytMusicService.getMoodPlaylists as jest.Mock;
    const mockGetBrowsePlaylist = ytMusicService.getBrowsePlaylist as jest.Mock;
    const mockGetBrowseAlbum = ytMusicService.getBrowseAlbum as jest.Mock;
    const mockGetLibraryPlaylists =
        ytMusicService.getLibraryPlaylists as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        _resetYtBrowseCache();
        mockGetSystemSettings.mockResolvedValue({ ytMusicEnabled: true });
        mockFindLink.mockResolvedValue({
            userId: "user-1",
            ytMusicOAuthJson: "first",
        });
    });

    it("requires auth for GET /api/browse/ytmusic/charts", async () => {
        const res = await request(app).get("/api/browse/ytmusic/charts");

        expect(res.status).toBe(401);
        expect(res.body).toEqual(
            expect.objectContaining({ error: expect.any(String) }),
        );
    });

    it("returns charts payload with source metadata", async () => {
        const charts = {
            songs: [{ videoId: "vid-1", title: "Song 1" }],
            videos: [],
            artists: [],
        };
        mockGetCharts.mockResolvedValueOnce(charts);

        const res = await request(app)
            .get("/api/browse/ytmusic/charts?country=CA")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            charts,
            country: "CA",
            source: "ytmusic",
        });
        expect(mockGetCharts).toHaveBeenCalledWith("CA", "user-1");
    });

    it("returns categories and marks source as ytmusic", async () => {
        const categories = [
            { title: "Focus", params: "focus-param" },
            { title: "Energy", params: "energy-param" },
        ];
        mockGetMoodCategories.mockResolvedValueOnce(categories);

        const res = await request(app)
            .get("/api/browse/ytmusic/categories")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            categories,
            source: "ytmusic",
        });
    });

    it("returns home shelves and clamps limit values into allowed bounds", async () => {
        mockGetHome.mockResolvedValueOnce([{ title: "For You", contents: [] }]);

        const invalidLimitRes = await request(app)
            .get("/api/browse/ytmusic/home?limit=-4")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(invalidLimitRes.status).toBe(200);
        expect(mockGetHome).toHaveBeenCalledWith(1, "user-1");

        mockGetHome.mockResolvedValueOnce([{ title: "For You", contents: [] }]);

        const cappedLimitRes = await request(app)
            .get("/api/browse/ytmusic/home?limit=999")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(cappedLimitRes.status).toBe(200);
        expect(mockGetHome).toHaveBeenCalledWith(20, "user-1");
    });

    it("sanitizes sidecar 4xx home responses and logs their detail", async () => {
        mockGetHome.mockRejectedValueOnce({
            response: {
                status: 422,
                data: { detail: SIDECAR_DETAIL },
            },
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/home")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(422);
        expect(res.body).toEqual({
            error: "Invalid request for home content",
        });
        expect(JSON.stringify(res.body)).not.toContain(SIDECAR_DETAIL);
        expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).toContain(
            SIDECAR_DETAIL,
        );
    });

    it("validates mood params and returns payload", async () => {
        mockGetMoodPlaylists.mockResolvedValueOnce([
            {
                playlistId: "pl-1",
                title: "Focus",
                thumbnailUrl: null,
                author: "YT Music",
            },
        ]);

        const okRes = await request(app)
            .get("/api/browse/ytmusic/mood-playlists?params=focus_vibes")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(okRes.status).toBe(200);
        expect(okRes.body).toEqual({
            playlists: [
                {
                    playlistId: "pl-1",
                    title: "Focus",
                    thumbnailUrl: null,
                    author: "YT Music",
                },
            ],
            source: "ytmusic",
        });
        expect(mockGetMoodPlaylists).toHaveBeenCalledWith(
            "focus_vibes",
            "user-1",
        );

        const invalidRes = await request(app)
            .get("/api/browse/ytmusic/mood-playlists?params=%20%20%20")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(invalidRes.status).toBe(400);
        expect(mockGetMoodPlaylists).toHaveBeenCalledTimes(1);
    });

    it("maps sidecar 4xx mood-playlists responses to route 4xx", async () => {
        mockGetMoodPlaylists.mockRejectedValueOnce({
            response: {
                status: 422,
                data: { detail: SIDECAR_DETAIL },
            },
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/mood-playlists?params=bad")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(422);
        expect(res.body).toEqual({
            error: "Invalid request for mood playlists",
        });
        expect(JSON.stringify(res.body)).not.toContain(SIDECAR_DETAIL);
        expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).toContain(
            SIDECAR_DETAIL,
        );
    });

    it("caps playlist limit and returns playlist payload", async () => {
        mockGetBrowsePlaylist.mockResolvedValueOnce({
            id: "playlist-1",
            title: "Top Tracks",
            tracks: [{ videoId: "vid-1", title: "Song 1" }],
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/playlist/playlist-1?limit=999")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "playlist-1",
                source: "ytmusic",
            }),
        );
        expect(mockGetBrowsePlaylist).toHaveBeenCalledWith("playlist-1", 500);
    });

    it("maps sidecar 404 playlist responses to route 404", async () => {
        mockGetBrowsePlaylist.mockRejectedValueOnce({
            response: { status: 404 },
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/playlist/missing-playlist")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Playlist not found" });
    });

    it("returns album normalized to playlist shape", async () => {
        mockGetBrowseAlbum.mockResolvedValueOnce({
            browseId: "MPREb_abc123",
            title: "Test Album",
            artist: "Test Artist",
            artists: ["Test Artist"],
            year: "2024",
            trackCount: 2,
            duration: "25 minutes",
            type: "Album",
            thumbnails: [{ url: "http://img/large", width: 500, height: 500 }],
            coverUrl: "http://img/large",
            tracks: [
                {
                    videoId: "vid1",
                    title: "Track One",
                    artist: "Test Artist",
                    artists: ["Test Artist"],
                    trackNumber: 1,
                    duration: "3:45",
                    duration_seconds: 225,
                    isExplicit: false,
                    likeStatus: null,
                },
            ],
            description: "A great album",
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/album/MPREb_abc123")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "MPREb_abc123",
                title: "Test Album",
                description: "Test Artist \u00B7 2024",
                source: "ytmusic",
                type: "album",
                trackCount: 2,
                thumbnailUrl: "http://img/large",
            }),
        );
        expect(res.body.tracks).toHaveLength(1);
        expect(res.body.tracks[0]).toEqual(
            expect.objectContaining({
                videoId: "vid1",
                title: "Track One",
                artist: "Test Artist",
                album: "Test Album",
                duration: 225,
            }),
        );
        expect(mockGetBrowseAlbum).toHaveBeenCalledWith("MPREb_abc123");
    });

    it("maps sidecar 404 album responses to route 404", async () => {
        mockGetBrowseAlbum.mockRejectedValueOnce({
            response: { status: 404 },
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/album/MPREb_missing")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Album not found" });
    });

    it("returns multiple home shelves with expected shape", async () => {
        const shelves = [
            {
                title: "Listen again",
                contents: [
                    {
                        title: "Chill Vibes",
                        playlistId: "PL1",
                        thumbnailUrl: "http://img/1",
                        subtitle: "Lo-Fi Radio",
                    },
                ],
            },
            {
                title: "Trending",
                contents: [
                    {
                        title: "Hot Album",
                        browseId: "BR1",
                        thumbnailUrl: null,
                        subtitle: "New release",
                    },
                ],
            },
        ];
        mockGetHome.mockResolvedValueOnce(shelves);

        const res = await request(app)
            .get("/api/browse/ytmusic/home?limit=6")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            shelves,
            source: "ytmusic",
        });
        expect(mockGetHome).toHaveBeenCalledWith(6, "user-1");
    });

    const readMixes = () =>
        request(app)
            .get("/api/browse/ytmusic/mixes")
            .set(AUTH_HEADER, AUTH_VALUE);
    const mix = (title: string) => ({
        playlistId: "mix-" + title,
        title,
        description: "",
        thumbnails: [],
        count: null,
    });
    it("keeps cached mixes on the granting account, including after disconnect", async () => {
        mockGetLibraryPlaylists
            .mockResolvedValueOnce([mix("A")])
            .mockResolvedValueOnce([mix("B")]);
        expect((await readMixes()).body.mixes).toEqual([mix("A")]);
        expect((await readMixes()).body.mixes).toEqual([mix("A")]);
        mockFindLink.mockResolvedValue({
            userId: "user-1",
            ytMusicOAuthJson: "second",
        });
        expect((await readMixes()).body.mixes).toEqual([mix("B")]);
        mockFindLink.mockResolvedValue({
            userId: "user-1",
            ytMusicOAuthJson: null,
        });
        expect((await readMixes()).body.mixes).toEqual([]);
        expect(mockGetLibraryPlaylists).toHaveBeenCalledTimes(2);
    });

    it("drops a reply after a different grant replaces the saved link", async () => {
        mockGetLibraryPlaylists
            .mockImplementationOnce(async () => {
                mockFindLink.mockResolvedValue({
                    userId: "user-1",
                    ytMusicOAuthJson: "other",
                });
                return [mix("retired")];
            })
            .mockResolvedValueOnce([mix("current")]);
        expect((await readMixes()).body.mixes).toEqual([]);
        expect((await readMixes()).body.mixes).toEqual([mix("current")]);
    });

    it("rejects malformed personal data before caching it", async () => {
        mockGetLibraryPlaylists
            .mockResolvedValueOnce([{ playlistId: 22 }])
            .mockResolvedValueOnce([
                { ...mix("current"), extra: SIDECAR_DETAIL },
            ]);
        expect((await readMixes()).status).toBe(500);
        expect((await readMixes()).body.mixes).toEqual([mix("current")]);
    });

    it("does not log a provider failure message", async () => {
        mockGetLibraryPlaylists.mockRejectedValueOnce(
            new Error(SIDECAR_DETAIL),
        );
        expect((await readMixes()).status).toBe(500);
        expect(
            JSON.stringify(jest.mocked(logger.error).mock.calls),
        ).not.toContain(SIDECAR_DETAIL);
    });

    it("returns personalized mixes from ytmusic with source metadata", async () => {
        const mixes = [
            {
                playlistId: "RDTMAK5uy_abc",
                title: "My Supermix",
                description: "A mix of everything",
                thumbnails: [{ url: "http://img/1", width: 226 }],
                count: "50+ songs",
            },
        ];
        mockGetLibraryPlaylists.mockResolvedValueOnce(mixes);

        const res = await request(app)
            .get("/api/browse/ytmusic/mixes")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            mixes,
            source: "ytmusic",
        });
        expect(mockGetLibraryPlaylists).toHaveBeenCalledWith(
            "user-1",
            25,
            true,
        );
    });

    it("returns empty mixes array when user has no YT Music OAuth", async () => {
        const axiosError: any = new Error("401");
        axiosError.response = { status: 401 };
        mockGetLibraryPlaylists.mockRejectedValueOnce(axiosError);

        const res = await request(app)
            .get("/api/browse/ytmusic/mixes")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            mixes: [],
            source: "ytmusic",
        });
    });

    it("omits sidecar detail from rejected mixes responses and logs", async () => {
        mockGetLibraryPlaylists.mockRejectedValueOnce({
            response: {
                status: 422,
                data: { detail: SIDECAR_DETAIL },
            },
        });

        const res = await request(app)
            .get("/api/browse/ytmusic/mixes")
            .set(AUTH_HEADER, AUTH_VALUE);

        expect(res.status).toBe(422);
        expect(res.body).toEqual({ error: "Invalid request for mixes" });
        expect(JSON.stringify(res.body)).not.toContain(SIDECAR_DETAIL);
        expect(
            JSON.stringify(jest.mocked(logger.warn).mock.calls),
        ).not.toContain(SIDECAR_DETAIL);
    });
});

const requestPrivateMixes = () =>
    request(app).get("/api/browse/ytmusic/mixes").set(AUTH_HEADER, AUTH_VALUE);
const mixPlaylists = jest.mocked(ytMusicService.getLibraryPlaylists);
const grantingRow = (value: string) => ({
    userId: "user-1",
    ytMusicOAuthJson: value,
});

function beginMixCheck() {
    jest.clearAllMocks();
    _resetYtBrowseCache();
    mockGetSystemSettings.mockResolvedValue({ ytMusicEnabled: true });
    mixPlaylists.mockResolvedValue([]);
}

describe("mix listener checks", () => {
    beforeEach(beginMixCheck);
    afterEach(() => {
        jest.restoreAllMocks();
    });
    it("refuses another listener's row before touching the sidecar", async () => {
        mockFindLink.mockResolvedValue({
            ...grantingRow("legacy"),
            userId: "elsewhere",
        });
        const res = await requestPrivateMixes();
        expect(res.status).toBe(200);
        expect(res.body.mixes).toEqual([]);
        expect(ytMusicService.getAuthStatus).not.toHaveBeenCalled();
        expect(mixPlaylists).not.toHaveBeenCalled();
    });

    it("rejects an invalid v2 salt even if the status check passed", async () => {
        mockFindLink.mockResolvedValue(
            grantingRow("v2:short:invalid:tag:value"),
        );
        const res = await requestPrivateMixes();
        expect(res.status).toBe(200);
        expect(res.body.mixes).toEqual([]);
        expect(mixPlaylists).not.toHaveBeenCalled();
    });

    it("rejects a link replaced while deriving an older revision", async () => {
        mockFindLink.mockResolvedValue(grantingRow("legacy"));
        const derive = jest
            .spyOn(crypto, "scrypt")
            .mockImplementation((_password, _salt, _length, _options, done) => {
                mockFindLink.mockResolvedValue(grantingRow("replacement"));
                done(null, Buffer.alloc(32));
            });
        const res = await requestPrivateMixes();
        expect(res.status).toBe(200);
        expect(derive).toHaveBeenCalledTimes(1);
        expect(mixPlaylists).not.toHaveBeenCalled();
        expect(res.body.mixes).toEqual([]);
    });
});

describe("mix credential privacy", () => {
    beforeEach(beginMixCheck);
    afterEach(() => {
        jest.restoreAllMocks();
    });
    const grant = [
        "v2",
        "a".repeat(32),
        "b".repeat(24),
        "c".repeat(32),
        "deadbeef",
    ].join(":");

    it("denies a warm cache hit when the same envelope fails authentication", async () => {
        mockFindLink.mockResolvedValue(grantingRow(grant));
        mixPlaylists.mockResolvedValueOnce([
            {
                title: "Private",
                playlistId: "mix-private",
                description: "",
                thumbnails: [],
                count: null,
            },
        ]);
        expect((await requestPrivateMixes()).body.mixes).toHaveLength(1);
        jest.mocked(decrypt).mockImplementationOnce(() => {
            throw new Error(SIDECAR_DETAIL);
        });
        expect((await requestPrivateMixes()).body.mixes).toEqual([]);
        expect(mixPlaylists).toHaveBeenCalledTimes(1);
        expect(
            JSON.stringify(jest.mocked(logger.debug).mock.calls),
        ).not.toContain(SIDECAR_DETAIL);
    });

    it("never uses a fast digest of a complete stored grant", async () => {
        mockFindLink.mockResolvedValue(grantingRow(grant));
        const digest = jest.spyOn(cacheHelpers, "buildSha256CacheKey");
        const derive = jest.spyOn(crypto, "scrypt");
        expect((await requestPrivateMixes()).status).toBe(200);
        expect((await requestPrivateMixes()).status).toBe(200);
        expect(mixPlaylists).toHaveBeenCalledTimes(1);
        expect(derive).not.toHaveBeenCalled();
        expect(
            digest.mock.calls.some(([v]) => v.identity.includes(grant)),
        ).toBe(false);
        expect(
            digest.mock.calls.some(([v]) => v.identity.includes("deadbeef")),
        ).toBe(false);
    });
});
