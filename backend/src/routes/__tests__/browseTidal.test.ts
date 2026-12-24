import type { NextFunction, Request, Response } from "express";
import fs from "fs";
import os from "os";
import path from "path";
import request from "supertest";
import { TidalBrowseSessionError } from "../../services/tidalBrowseResponses";
import { BrowseCacheBusy } from "../../services/browseResultCache";
import { logger } from "../../utils/logger";

// ── Auth mock: header-gated so we can test 401 explicitly ───────
const AUTH_HEADER = "x-test-auth";
const AUTH_VALUE = "ok";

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

jest.mock("../../middleware/rateLimiter", () => ({
    imageLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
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

// ── Stub out dependencies that browse.ts imports but we don't need ──
jest.mock("../../services/spotify", () => ({
    spotifyService: { parseUrl: jest.fn() },
}));
jest.mock("../../services/deezer", () => ({
    deezerService: { parseUrl: jest.fn() },
}));
jest.mock("../../services/youtubeMusic", () => ({
    ytMusicService: {},
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../services/tidalCredentials", () => ({
    openTidalListener: async (userId: string) => userId,
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

// ── TIDAL streaming service mock ────────────────────────────────
const tidalStreamingService = {
    isEnabled: jest.fn(),
    isAvailable: jest.fn(),
    getBrowseContext: jest.fn(),
    getUserPreferredQuality: jest.fn(),
    getHomeShelves: jest.fn(),
    getExploreShelves: jest.fn(),
    getGenres: jest.fn(),
    getMoods: jest.fn(),
    getMixes: jest.fn(),
    getGenrePlaylists: jest.fn(),
    getBrowsePlaylist: jest.fn(),
    getBrowseMix: jest.fn(),
};
jest.mock("../../services/tidalStreaming", () => ({
    tidalStreamingService,
}));

// ── Browse image cache — stub to avoid disk I/O ─────────────────
jest.mock("../../services/browseImageCache", () => ({
    getBrowseImageCacheRoot: () => os.tmpdir(),
    browseImageCacheKey: jest.fn((url: string) => `hash:${url}`),
    getBrowseImageFromCache: jest.fn(),
    fetchAndCacheBrowseImage: jest.fn(),
}));

jest.mock("../../config", () => ({ config: { ytmusicRegion: "US" } }));

import router, { _resetTidalBrowseCache } from "../browse";
import { createRouteTestApp } from "./helpers/createRouteTestApp";

const app = createRouteTestApp("/api/browse", router);

// ── Fixtures ────────────────────────────────────────────────────

const SHELF_FIXTURE = [
    {
        title: "Featured Playlists",
        contents: [
            {
                type: "playlist",
                playlistId: "abc-123",
                title: "Top Hits",
                thumbnailUrl: "https://resources.tidal.com/images/abc.jpg",
                subtitle: "Updated weekly",
            },
        ],
    },
];

const GENRE_FIXTURE = [
    {
        name: "Pop",
        path: "Pop",
        hasPlaylists: true,
        imageUrl: "https://resources.tidal.com/images/pop.jpg",
    },
    {
        name: "Rock",
        path: "Rock",
        hasPlaylists: true,
        imageUrl: null,
    },
];

const MOOD_FIXTURE = [
    {
        name: "Chill",
        path: "Chill",
        hasPlaylists: true,
        imageUrl: "https://resources.tidal.com/images/chill.jpg",
    },
];

const MIX_FIXTURE = [
    {
        mixId: "mix-001",
        title: "My Daily Discovery",
        subTitle: "A mix made for you",
        thumbnailUrl: "https://resources.tidal.com/images/mix.jpg",
    },
];

const GENRE_PLAYLISTS_FIXTURE = [
    {
        playlistId: "pl-pop-1",
        title: "Pop Hits",
        thumbnailUrl: "https://resources.tidal.com/images/pophits.jpg",
        numTracks: 50,
    },
];

const PLAYLIST_DETAIL_FIXTURE = {
    id: "pl-001",
    title: "Top Hits",
    trackCount: 2,
    thumbnailUrl: "https://resources.tidal.com/images/playlist.jpg",
    tracks: [
        {
            trackId: 12345,
            title: "Song One",
            artist: "Artist A",
            artists: ["Artist A", "Artist B"],
            album: "Album X",
            duration: 210,
            isrc: "USRC17607839",
            thumbnailUrl: "https://resources.tidal.com/images/song1.jpg",
        },
        {
            trackId: 67890,
            title: "Song Two",
            artist: "Artist C",
            artists: ["Artist C"],
            album: "Album Y",
            duration: 185,
            isrc: null,
            thumbnailUrl: null,
        },
    ],
};

const MIX_DETAIL_FIXTURE = {
    id: "mix-001",
    title: "My Daily Discovery",
    trackCount: 1,
    thumbnailUrl: "https://resources.tidal.com/images/mix.jpg",
    tracks: [
        {
            trackId: 11111,
            title: "Mix Track",
            artist: "Mix Artist",
            artists: ["Mix Artist"],
            album: "Mix Album",
            duration: 240,
            isrc: "GBDVX1100012",
            thumbnailUrl: null,
        },
    ],
};

// ── Tests ───────────────────────────────────────────────────────

function read(path: string) {
    return request(app)
        .get("/api/browse/tidal/" + path)
        .set(AUTH_HEADER, AUTH_VALUE);
}

const accountRoutes = [
    {
        path: "home",
        load: tidalStreamingService.getHomeShelves,
        initial: SHELF_FIXTURE,
        next: [],
    },
    {
        path: "explore",
        load: tidalStreamingService.getExploreShelves,
        initial: SHELF_FIXTURE,
        next: [],
    },
    {
        path: "genres",
        load: tidalStreamingService.getGenres,
        initial: GENRE_FIXTURE,
        next: [],
    },
    {
        path: "moods",
        load: tidalStreamingService.getMoods,
        initial: MOOD_FIXTURE,
        next: [],
    },
    {
        path: "mixes",
        load: tidalStreamingService.getMixes,
        initial: MIX_FIXTURE,
        next: [],
    },
    {
        path: "genre-playlists?path=Pop",
        load: tidalStreamingService.getGenrePlaylists,
        initial: GENRE_PLAYLISTS_FIXTURE,
        next: [],
    },
    {
        path: "playlist/pl-001",
        load: tidalStreamingService.getBrowsePlaylist,
        initial: PLAYLIST_DETAIL_FIXTURE,
        next: { ...PLAYLIST_DETAIL_FIXTURE, title: "other" },
    },
    {
        path: "mix/mix-001",
        load: tidalStreamingService.getBrowseMix,
        initial: MIX_DETAIL_FIXTURE,
        next: { ...MIX_DETAIL_FIXTURE, title: "other", subTitle: "new" },
    },
];

const firstSession = {
    listener: "user-1",
    quality: "HIGH",
    scope: "first-session",
};
const secondSession = { ...firstSession, scope: "second-session" };
const firstListener = { userId: "user-1", scope: firstSession.scope };

function accountTests() {
    it.each(accountRoutes)(
        "retires cached $path when the same listener links another account",
        async ({ path, load, initial, next }) => {
            load.mockResolvedValueOnce(initial).mockResolvedValueOnce(next);
            const original = await read(path);
            const cached = await read(path);
            expect(original.status).toBe(200);
            expect(cached.body).toEqual(original.body);
            expect(load).toHaveBeenCalledTimes(1);
            tidalStreamingService.getBrowseContext.mockResolvedValue(
                secondSession,
            );
            const linked = await read(path);
            expect(linked.status).toBe(200);
            expect(load).toHaveBeenCalledTimes(2);
            expect(linked.body).not.toEqual(original.body);
            expect(JSON.stringify(linked.body)).not.toContain("second-session");
            for (const reply of [original, cached, linked])
                expect(reply.headers["cache-control"]).toContain("no-store");
        },
    );

    it.each([403, 409] as const)(
        "discards a late result on disconnect or replacement (%s)",
        async (status) => {
            const load = tidalStreamingService.getHomeShelves;
            load.mockRejectedValueOnce(new TidalBrowseSessionError(status));
            const late = await read("home");
            expect(late.status).toBe(status);
            expect(late.body).toEqual({
                error:
                    status === 403
                        ? "TIDAL credentials not authenticated"
                        : "TIDAL session changed",
            });
            load.mockResolvedValueOnce([]);
            expect((await read("home")).body).toEqual({
                shelves: [],
                source: "tidal",
            });
            expect(load).toHaveBeenCalledTimes(2);
        },
    );
}

function concurrencyTests() {
    it("serves hits and joins matching reads when all 64 fill slots are busy", async () => {
        const load = tidalStreamingService.getBrowseMix;
        load.mockResolvedValueOnce(MIX_DETAIL_FIXTURE);
        expect((await read("mix/warm")).status).toBe(200);
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        let ready!: () => void;
        const occupied = new Promise<void>((resolve) => {
            ready = resolve;
        });
        load.mockImplementation(async () => {
            if (load.mock.calls.length === 65) ready();
            await barrier;
            return MIX_DETAIL_FIXTURE;
        });
        const pending = Array.from({ length: 64 }, (_, i) =>
            read("mix/m" + i).then((response) => response.status),
        );
        try {
            await occupied;
            expect((await read("mix/warm")).status).toBe(200);
            const joined = read("mix/m0").then((response) => response.status);
            const overloaded = await read("mix/m64");
            expect(overloaded.status).toBe(503);
            expect(overloaded.body).toEqual({ error: "TIDAL browse is busy" });
            pending.push(joined);
        } finally {
            release();
            expect(await Promise.all(pending)).toEqual(Array(65).fill(200));
        }
        expect(load).toHaveBeenCalledTimes(65);
        expect((await read("mix/m64")).status).toBe(200);
    });
}

function failureTests() {
    it.each([
        [new BrowseCacheBusy(), 503],
        [new TidalBrowseSessionError(409), 409],
    ] as const)(
        "preserves a failed connection check even with a warm cache %#",
        async (error, status) => {
            const load = tidalStreamingService.getHomeShelves;
            load.mockResolvedValueOnce(SHELF_FIXTURE);
            expect((await read("home")).status).toBe(200);
            tidalStreamingService.getBrowseContext.mockRejectedValueOnce(error);
            const response = await read("home");
            expect(response.status).toBe(status);
            expect(response.body.shelves).toBeUndefined();
            expect(load).toHaveBeenCalledTimes(1);
        },
    );
    it.each([
        [401, 403, "TIDAL credentials not authenticated"],
        [409, 409, "TIDAL session changed"],
        [502, 500, "Failed to fetch TIDAL home content"],
    ] as const)(
        "preserves safe sidecar status handling for %d",
        async (upstream, status, error) => {
            const load = tidalStreamingService.getHomeShelves;
            load.mockRejectedValueOnce({
                response: {
                    status: upstream,
                    data: { detail: "private-marker" },
                },
            }).mockResolvedValueOnce([]);
            const failed = await read("home");
            expect(failed.status).toBe(status);
            expect(failed.body).toEqual({ error });
            expect(
                JSON.stringify(jest.mocked(logger.error).mock.calls),
            ).not.toContain("private-marker");
            expect((await read("home")).status).toBe(200);
            expect(load).toHaveBeenCalledTimes(2);
        },
    );
    it("never falls back to cached data when a credential check throws", async () => {
        const load = tidalStreamingService.getHomeShelves;
        load.mockResolvedValueOnce(SHELF_FIXTURE).mockResolvedValueOnce([]);
        const first = await read("home");
        tidalStreamingService.getBrowseContext.mockRejectedValueOnce(
            new Error("private-marker"),
        );
        const uncached = await read("home");
        expect(uncached.status).toBe(403);
        expect(uncached.body).toEqual({
            error: "TIDAL credentials not authenticated",
        });
        expect((await read("home")).body).toEqual(first.body);
        expect(load).toHaveBeenCalledTimes(1);
    });
    it("does not return prior results after credentials disappear", async () => {
        tidalStreamingService.getHomeShelves.mockResolvedValueOnce(
            SHELF_FIXTURE,
        );
        expect((await read("home")).status).toBe(200);
        tidalStreamingService.getBrowseContext.mockResolvedValue(null);
        expect((await read("home")).status).toBe(403);
        expect(tidalStreamingService.getHomeShelves).toHaveBeenCalledTimes(1);
    });
}

function payloadTests() {
    it("rejects malformed shelf results and never caches failures", async () => {
        tidalStreamingService.getHomeShelves
            .mockResolvedValueOnce([{ title: "private-marker" }])
            .mockResolvedValueOnce([
                { ...SHELF_FIXTURE[0], access_token: "private-marker" },
            ]);
        const bad = await read("home");
        const repaired = await read("home");
        expect(bad.status).toBe(500);
        expect(repaired.body).toEqual({
            shelves: SHELF_FIXTURE,
            source: "tidal",
        });
        expect(
            JSON.stringify([bad.body, jest.mocked(logger.error).mock.calls]),
        ).not.toContain("private-marker");
    });
    it("omits upstream error details from the reply and the log", async () => {
        tidalStreamingService.getBrowseMix.mockRejectedValueOnce(
            new Error("private-marker"),
        );
        const failed = await read("mix/m1");
        expect(failed.status).toBe(500);
        expect(logger.error).toHaveBeenCalled();
        expect(
            JSON.stringify([failed.body, jest.mocked(logger.error).mock.calls]),
        ).not.toContain("private-marker");
    });
}

describe("browse tidal routes", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        _resetTidalBrowseCache();
        for (const { load } of accountRoutes) load.mockReset();
        mockGetSystemSettings.mockResolvedValue({ ytMusicEnabled: true });
        tidalStreamingService.isEnabled.mockResolvedValue(true);
        tidalStreamingService.isAvailable.mockResolvedValue(true);
        tidalStreamingService.getUserPreferredQuality.mockResolvedValue("HIGH");
        tidalStreamingService.getBrowseContext.mockResolvedValue(firstSession);
    });

    describe("linked accounts", accountTests);
    describe("concurrent requests", concurrencyTests);
    it("finishes the requested quality when a setting changes on the same account", async () => {
        const load = tidalStreamingService.getHomeShelves;
        load.mockImplementationOnce(async () => {
            tidalStreamingService.getBrowseContext.mockResolvedValue({
                ...firstSession,
                quality: "LOSSLESS",
            });
            return SHELF_FIXTURE;
        }).mockResolvedValueOnce([]);
        expect((await read("home")).status).toBe(200);
        expect((await read("home")).body).toEqual({
            shelves: [],
            source: "tidal",
        });
        expect(load).toHaveBeenCalledTimes(2);
    });
    describe("personal data failures", failureTests);
    describe("provider payloads", payloadTests);
    it("reuses only an identical quality, playlist and effective limit", async () => {
        const fetch = tidalStreamingService.getBrowsePlaylist.mockResolvedValue(
            PLAYLIST_DETAIL_FIXTURE,
        );
        for (const limit of [500, 999, 25])
            await read("playlist/p?limit=" + limit);
        expect(fetch).toHaveBeenCalledTimes(2);
        tidalStreamingService.getBrowseContext.mockResolvedValue({
            ...firstSession,
            quality: "LOSSLESS",
        });
        await read("playlist/p?limit=25");
        expect(fetch).toHaveBeenLastCalledWith(
            firstListener,
            "p",
            "LOSSLESS",
            25,
        );
        await read("playlist/other?limit=25");
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    // ── 1. Image proxy host validation ──────────────────────────

    describe("GET /api/browse/tidal/image", () => {
        it("proxies images from resources.tidal.com (200)", async () => {
            const { fetchAndCacheBrowseImage } =
                require("../../services/browseImageCache") as any;
            const filePath = path.join(
                os.tmpdir(),
                `browse-tidal-test-${Date.now()}.img`,
            );
            fs.writeFileSync(filePath, Buffer.from([0xff, 0xd8, 0xff]));
            fetchAndCacheBrowseImage.mockResolvedValueOnce({
                filePath,
                contentType: "image/jpeg",
            });

            try {
                const res = await request(app)
                    .get(
                        "/api/browse/tidal/image?url=https://resources.tidal.com/images/abc.jpg",
                    )
                    .set(AUTH_HEADER, AUTH_VALUE);

                expect(res.status).toBe(200);
            } finally {
                fs.rmSync(filePath, { force: true });
            }
        });

        it("blocks disallowed hosts with 400", async () => {
            const res = await request(app)
                .get(
                    "/api/browse/tidal/image?url=https://evil.example.com/bad.jpg",
                )
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(400);
            expect(res.body).toEqual(
                expect.objectContaining({
                    error: expect.stringContaining("not allowed"),
                }),
            );
        });

        it("returns 400 when URL param is missing", async () => {
            const res = await request(app)
                .get("/api/browse/tidal/image")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(400);
            expect(res.body).toEqual(
                expect.objectContaining({ error: expect.any(String) }),
            );
        });
    });

    // ── 2. 403 when TIDAL not enabled ───────────────────────────

    describe("403 when TIDAL is not enabled", () => {
        beforeEach(() => {
            tidalStreamingService.isEnabled.mockResolvedValue(false);
        });

        const tidalBrowseRoutes = [
            "/api/browse/tidal/home",
            "/api/browse/tidal/explore",
            "/api/browse/tidal/genres",
            "/api/browse/tidal/moods",
            "/api/browse/tidal/mixes",
            "/api/browse/tidal/genre-playlists?path=Pop",
            "/api/browse/tidal/playlist/pl-001",
            "/api/browse/tidal/mix/mix-001",
        ] as const;

        for (const route of tidalBrowseRoutes) {
            it(`returns 403 for ${route}`, async () => {
                const res = await request(app)
                    .get(route)
                    .set(AUTH_HEADER, AUTH_VALUE);

                expect(res.status).toBe(403);
                expect(res.body).toEqual(
                    expect.objectContaining({
                        error: expect.stringContaining("TIDAL"),
                    }),
                );
            });
        }
    });

    // ── 3. Browse routes return correct shapes ──────────────────

    describe("GET /api/browse/tidal/home", () => {
        it("returns shelves with source tidal", async () => {
            tidalStreamingService.getHomeShelves.mockResolvedValueOnce(
                SHELF_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/home")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                shelves: SHELF_FIXTURE,
                source: "tidal",
            });
            expect(tidalStreamingService.getHomeShelves).toHaveBeenCalledWith(
                firstListener,
                "HIGH",
            );
        });
    });

    describe("GET /api/browse/tidal/explore", () => {
        it("returns shelves with source tidal", async () => {
            tidalStreamingService.getExploreShelves.mockResolvedValueOnce(
                SHELF_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/explore")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                shelves: SHELF_FIXTURE,
                source: "tidal",
            });
            expect(
                tidalStreamingService.getExploreShelves,
            ).toHaveBeenCalledWith(firstListener, "HIGH");
        });
    });

    describe("GET /api/browse/tidal/genres", () => {
        it("returns genres with source tidal", async () => {
            tidalStreamingService.getGenres.mockResolvedValueOnce(
                GENRE_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/genres")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                genres: GENRE_FIXTURE,
                source: "tidal",
            });
            expect(tidalStreamingService.getGenres).toHaveBeenCalledWith(
                firstListener,
                "HIGH",
            );
        });
    });

    describe("GET /api/browse/tidal/moods", () => {
        it("returns moods with source tidal", async () => {
            tidalStreamingService.getMoods.mockResolvedValueOnce(MOOD_FIXTURE);

            const res = await request(app)
                .get("/api/browse/tidal/moods")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                moods: MOOD_FIXTURE,
                source: "tidal",
            });
            expect(tidalStreamingService.getMoods).toHaveBeenCalledWith(
                firstListener,
                "HIGH",
            );
        });
    });

    describe("GET /api/browse/tidal/mixes", () => {
        it("returns mixes with source tidal", async () => {
            tidalStreamingService.getMixes.mockResolvedValueOnce(MIX_FIXTURE);

            const res = await request(app)
                .get("/api/browse/tidal/mixes")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                mixes: MIX_FIXTURE,
                source: "tidal",
            });
            expect(tidalStreamingService.getMixes).toHaveBeenCalledWith(
                firstListener,
                "HIGH",
            );
        });
    });

    describe("GET /api/browse/tidal/genre-playlists", () => {
        it("returns playlists for a given genre path", async () => {
            tidalStreamingService.getGenrePlaylists.mockResolvedValueOnce(
                GENRE_PLAYLISTS_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/genre-playlists?path=Pop")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                playlists: GENRE_PLAYLISTS_FIXTURE,
                source: "tidal",
            });
            expect(
                tidalStreamingService.getGenrePlaylists,
            ).toHaveBeenCalledWith(firstListener, "Pop", "HIGH");
        });

        it("returns 400 when path query param is missing", async () => {
            const res = await request(app)
                .get("/api/browse/tidal/genre-playlists")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(400);
            expect(res.body).toEqual(
                expect.objectContaining({ error: expect.any(String) }),
            );
        });
    });

    describe("GET /api/browse/tidal/playlist/:id", () => {
        it("returns playlist detail with tracks", async () => {
            tidalStreamingService.getBrowsePlaylist.mockResolvedValueOnce(
                PLAYLIST_DETAIL_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/playlist/pl-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                ...PLAYLIST_DETAIL_FIXTURE,
                source: "tidal",
            });
            expect(
                tidalStreamingService.getBrowsePlaylist,
            ).toHaveBeenCalledWith(firstListener, "pl-001", "HIGH", undefined);
        });

        it("forwards optional limit parameter", async () => {
            tidalStreamingService.getBrowsePlaylist.mockResolvedValueOnce(
                PLAYLIST_DETAIL_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/playlist/pl-001?limit=50")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(
                tidalStreamingService.getBrowsePlaylist,
            ).toHaveBeenCalledWith(firstListener, "pl-001", "HIGH", 50);
        });
    });

    describe("GET /api/browse/tidal/mix/:id", () => {
        it("returns mix detail with tracks", async () => {
            tidalStreamingService.getBrowseMix.mockResolvedValueOnce(
                MIX_DETAIL_FIXTURE,
            );

            const res = await request(app)
                .get("/api/browse/tidal/mix/mix-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                ...MIX_DETAIL_FIXTURE,
                source: "tidal",
            });
            expect(tidalStreamingService.getBrowseMix).toHaveBeenCalledWith(
                firstListener,
                "mix-001",
                "HIGH",
            );
        });
    });

    // ── 4. Caching behavior ─────────────────────────────────────

    describe("caching", () => {
        it("second call to /tidal/home returns cached data (service called once)", async () => {
            tidalStreamingService.getHomeShelves.mockResolvedValue(
                SHELF_FIXTURE,
            );

            const first = await request(app)
                .get("/api/browse/tidal/home")
                .set(AUTH_HEADER, AUTH_VALUE);

            const second = await request(app)
                .get("/api/browse/tidal/home")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(first.body).toEqual(second.body);
            expect(tidalStreamingService.getHomeShelves).toHaveBeenCalledTimes(
                1,
            );
        });

        it("second call to /tidal/genres returns cached data (service called once)", async () => {
            tidalStreamingService.getGenres.mockResolvedValue(GENRE_FIXTURE);

            const first = await request(app)
                .get("/api/browse/tidal/genres")
                .set(AUTH_HEADER, AUTH_VALUE);

            const second = await request(app)
                .get("/api/browse/tidal/genres")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(first.body).toEqual(second.body);
            expect(tidalStreamingService.getGenres).toHaveBeenCalledTimes(1);
        });

        it("second call to /tidal/playlist/:id returns cached data (service called once)", async () => {
            tidalStreamingService.getBrowsePlaylist.mockResolvedValue(
                PLAYLIST_DETAIL_FIXTURE,
            );

            const first = await request(app)
                .get("/api/browse/tidal/playlist/pl-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            const second = await request(app)
                .get("/api/browse/tidal/playlist/pl-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(first.body).toEqual(second.body);
            expect(
                tidalStreamingService.getBrowsePlaylist,
            ).toHaveBeenCalledTimes(1);
        });

        it("second call to /tidal/mix/:id returns cached data (service called once)", async () => {
            tidalStreamingService.getBrowseMix.mockResolvedValue(
                MIX_DETAIL_FIXTURE,
            );

            const first = await request(app)
                .get("/api/browse/tidal/mix/mix-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            const second = await request(app)
                .get("/api/browse/tidal/mix/mix-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(first.body).toEqual(second.body);
            expect(tidalStreamingService.getBrowseMix).toHaveBeenCalledTimes(1);
        });
    });

    // ── Auth gate ───────────────────────────────────────────────

    describe("401 when not authenticated", () => {
        it("returns 401 for /api/browse/tidal/home without auth header", async () => {
            const res = await request(app).get("/api/browse/tidal/home");

            expect(res.status).toBe(401);
            expect(res.body).toEqual(
                expect.objectContaining({ error: expect.any(String) }),
            );
        });
    });

    // ── 500 on service errors ───────────────────────────────────

    describe("500 on service errors", () => {
        it("returns 500 when getHomeShelves throws", async () => {
            tidalStreamingService.getHomeShelves.mockRejectedValueOnce(
                new Error("sidecar down"),
            );

            const res = await request(app)
                .get("/api/browse/tidal/home")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(500);
            expect(res.body).toEqual(
                expect.objectContaining({ error: expect.any(String) }),
            );
        });

        it("returns 500 when getBrowsePlaylist throws", async () => {
            tidalStreamingService.getBrowsePlaylist.mockRejectedValueOnce(
                new Error("sidecar down"),
            );

            const res = await request(app)
                .get("/api/browse/tidal/playlist/pl-001")
                .set(AUTH_HEADER, AUTH_VALUE);

            expect(res.status).toBe(500);
            expect(res.body).toEqual(
                expect.objectContaining({ error: expect.any(String) }),
            );
        });
    });
});
