import { Readable } from "node:stream";

const mockClient = {
    get: jest.fn(),
    post: jest.fn(),
};

const mockAxiosCreate = jest.fn((_config?: any) => mockClient);

// youtubeMusic.ts now reads config.internalApiSecret; mock config so the real
// module (which process.exit(1)s on missing env) never loads under jest.
const mockConfig: {
    internalApiSecret?: string;
    ytmusicStreamer: { url: string };
} = { ytmusicStreamer: { url: "http://127.0.0.1:8586" } };

jest.mock("../../config", () => ({ config: mockConfig }));

jest.mock("axios", () => ({
    __esModule: true,
    default: {
        create: (config: any) => mockAxiosCreate(config),
    },
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        child() {
            return this;
        },
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

import { ytMusicService, normalizeYtMusicStreamQuality } from "../youtubeMusic";
import { logger } from "../../utils/logger";

describe("youtubeMusic service", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.useRealTimers();
        mockConfig.internalApiSecret = undefined;
        (ytMusicService as any).loadAvailability.clear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe("internal-secret header (F31)", () => {
        it("attaches x-internal-secret to the sidecar client when configured", () => {
            mockConfig.internalApiSecret = "sek-123";
            jest.isolateModules(() => {
                require("../youtubeMusic");
            });
            expect(mockAxiosCreate).toHaveBeenCalledWith(
                expect.objectContaining({
                    headers: expect.objectContaining({
                        "x-internal-secret": "sek-123",
                    }),
                }),
            );
        });

        it("omits the header when no secret is configured (fail-closed at sidecar)", () => {
            mockConfig.internalApiSecret = undefined;
            jest.isolateModules(() => {
                require("../youtubeMusic");
            });
            const createArg = mockAxiosCreate.mock.calls.at(-1)?.[0] ?? {};
            expect(createArg.headers).toBeUndefined();
        });
    });

    describe("sidecar device replies", () => {
        const device = {
            device_code: "Case Sensitive",
            user_code: "aBcD",
            verification_url: "https://www.google.com/device",
            expires_in: 1_800,
            interval: 5,
        };
        const start = () => ytMusicService.initiateDeviceAuth("id", "fixture");
        function poll(data: unknown) {
            mockClient.post.mockResolvedValueOnce({ data });
            return ytMusicService.pollDeviceAuth("id", "fixture", "code");
        }

        it("keeps only device fields and preserves their exact values", async () => {
            mockClient.post.mockResolvedValueOnce({
                data: { ...device, private: "marker" },
            });
            await expect(start()).resolves.toStrictEqual(device);
        });

        it.each([
            { device_code: [] },
            { user_code: "  " },
            { verification_url: "http://www.google.com/device" },
            { verification_url: "https://google.com.example/device" },
            { verification_url: "https://user@google.com/device" },
            { verification_url: "https://google.com:88/device" },
            { verification_url: "https://google.com/ test" },
            { verification_url: "google.com/device" },
            { verification_url: "https://google.com\\device" },
            { interval: 0 },
            { interval: "5" },
            { expires_in: 2_147_484 },
            { expires_in: 0.5 },
        ])("rejects invalid device values %#", async (invalid) => {
            mockClient.post.mockResolvedValueOnce({
                data: { ...device, ...invalid },
            });
            await expect(start()).rejects.toThrow(
                "Invalid YouTube Music device response",
            );
        });

        it.each([
            { status: "error", error: "private-marker" },
            { status: "pending", error: "unknown" },
            { status: "pending", error: ["slow_down"] },
            { status: "success" },
            { status: "success", oauth_json: "broken" },
            { status: "success", oauth_json: "null" },
            { status: "success", oauth_json: '{"access_token":"  "}' },
            { status: "success", oauth_json: '{"access_token":12}' },
            {
                status: "success",
                oauth_json: '{"access_token":"abc","error":"denied"}',
            },
            { status: "unexpected" },
            null,
        ])(
            "stops polling on rejected or unusable exchanges %#",
            async (data) => {
                await expect(poll(data)).resolves.toStrictEqual({
                    status: "error",
                });
            },
        );

        it("only forwards a known delay and a complete successful exchange", async () => {
            const pending = { status: "pending", oauth_json: "private-marker" };
            await expect(
                poll({ ...pending, error: "slow_down" }),
            ).resolves.toStrictEqual({ status: "pending", error: "slow_down" });
            await expect(
                poll({ ...pending, error: "authorization_pending" }),
            ).resolves.toStrictEqual({ status: "pending" });
            const success = {
                status: "success",
                oauth_json: '{"access_token":"fixture", "expires_in":300}',
            };
            await expect(
                poll({ ...success, private: "marker" }),
            ).resolves.toStrictEqual(success);
        });
    });

    it("accepts the sidecar's authenticated reply without a reason", async () => {
        mockClient.get.mockResolvedValueOnce({ data: { authenticated: true } });
        await expect(
            ytMusicService.getAuthStatus("listener"),
        ).resolves.toStrictEqual({ authenticated: true });
    });

    it("requires a boolean connection and suppresses unrecognized status details", async () => {
        mockClient.get.mockResolvedValueOnce({
            data: { authenticated: "yes" },
        });
        await expect(ytMusicService.getAuthStatus("listener")).rejects.toThrow(
            "Invalid YouTube Music status",
        );
        mockClient.get.mockResolvedValueOnce({
            data: {
                authenticated: false,
                reason: "private-marker",
                enabled: true,
            },
        });
        await expect(
            ytMusicService.getAuthStatus("listener"),
        ).resolves.toStrictEqual({ authenticated: false });
        const missing = {
            authenticated: false,
            reason: "No OAuth credentials found",
        };
        mockClient.get.mockResolvedValueOnce({ data: missing });
        await expect(
            ytMusicService.getAuthStatus("listener"),
        ).resolves.toStrictEqual(missing);
    });

    it("rejects an unconfirmed clear without forwarding the reply", async () => {
        mockClient.post.mockResolvedValueOnce({
            data: { message: "private-marker" },
        });
        await expect(ytMusicService.clearAuth("listener")).rejects.toThrow(
            "YouTube Music credential update failed",
        );
    });

    it("requires a confirmed installation before reporting a connection", async () => {
        mockClient.post.mockResolvedValueOnce({
            data: { status: "error", private: "private-marker" },
        });
        await expect(
            ytMusicService.restoreOAuthWithCredentials("listener", "{}"),
        ).rejects.toThrow("YouTube Music credential update failed");
    });

    it("checks sidecar availability and handles auth/oath method payloads", async () => {
        mockClient.get.mockResolvedValueOnce({ status: 200 });
        await expect(ytMusicService.isAvailable()).resolves.toBe(true);
        expect(mockClient.get).toHaveBeenCalledWith("/health", {
            timeout: 5000,
        });

        // Reset availability memoization so the next check exercises the failure path.
        (ytMusicService as any).loadAvailability.clear();
        mockClient.get.mockRejectedValueOnce(new Error("down"));
        await expect(ytMusicService.isAvailable()).resolves.toBe(false);

        mockClient.get.mockResolvedValueOnce({
            data: { authenticated: true, reason: "ok" },
        });
        await expect(ytMusicService.getAuthStatus("u1")).resolves.toEqual({
            authenticated: true,
            reason: "ok",
        });
        expect(mockClient.get).toHaveBeenLastCalledWith("/auth/status", {
            params: { user_id: "u1" },
        });

        mockClient.post.mockResolvedValueOnce({ data: { status: "ok" } });
        await ytMusicService.restoreOAuth("u1", '{"access":"a"}');
        expect(mockClient.post).toHaveBeenLastCalledWith(
            "/auth/restore",
            { oauth_json: '{"access":"a"}' },
            { params: { user_id: "u1" } },
        );

        mockClient.post.mockResolvedValueOnce({ data: { status: "ok" } });
        await ytMusicService.clearAuth("u1");
        expect(mockClient.post).toHaveBeenLastCalledWith("/auth/clear", null, {
            params: { user_id: "u1" },
        });

        mockClient.post.mockResolvedValueOnce({
            data: {
                device_code: "dc",
                user_code: "uc",
                verification_url: "https://www.google.com/device",
                expires_in: 600,
                interval: 5,
            },
        });
        await expect(
            ytMusicService.initiateDeviceAuth("client-id", "client-secret"),
        ).resolves.toEqual(
            expect.objectContaining({
                device_code: "dc",
                user_code: "uc",
            }),
        );

        mockClient.post.mockResolvedValueOnce({
            data: { status: "pending", error: undefined },
        });
        await expect(
            ytMusicService.pollDeviceAuth("client-id", "client-secret", "dc"),
        ).resolves.toEqual({ status: "pending", error: undefined });
        expect(mockClient.post).toHaveBeenLastCalledWith(
            "/auth/device-code/exchange",
            {
                client_id: "client-id",
                client_secret: "client-secret",
                device_code: "dc",
            },
        );

        mockClient.post.mockResolvedValueOnce({ data: { status: "ok" } });
        await ytMusicService.restoreOAuthWithCredentials(
            "u1",
            '{"token":"x"}',
            "client-id",
            "client-secret",
        );
        expect(mockClient.post).toHaveBeenLastCalledWith(
            "/auth/restore",
            {
                oauth_json: '{"token":"x"}',
                client_id: "client-id",
                client_secret: "client-secret",
            },
            { params: { user_id: "u1" } },
        );

        mockClient.post.mockResolvedValueOnce({ data: { status: "ok" } });
        await ytMusicService.restoreOAuthWithCredentials("u2", '{"token":"y"}');
        expect(mockClient.post).toHaveBeenLastCalledWith(
            "/auth/restore",
            { oauth_json: '{"token":"y"}' },
            { params: { user_id: "u2" } },
        );
    });

    it("normalizes stream quality values from settings and requests", () => {
        expect(normalizeYtMusicStreamQuality("LOW")).toBe("low");
        expect(normalizeYtMusicStreamQuality(" medium ")).toBe("medium");
        expect(normalizeYtMusicStreamQuality("HIGH")).toBe("high");
        expect(normalizeYtMusicStreamQuality("LOSSLESS")).toBe("lossless");
        expect(normalizeYtMusicStreamQuality("original")).toBeUndefined();
        expect(normalizeYtMusicStreamQuality("ultra")).toBeUndefined();
        expect(normalizeYtMusicStreamQuality(undefined)).toBeUndefined();
    });

    it("retries search for retryable failures and throws non-retryable failures", async () => {
        jest.useFakeTimers();

        mockClient.post
            .mockRejectedValueOnce({
                response: { status: 429, headers: { "retry-after": "1" } },
            })
            .mockResolvedValueOnce({
                data: { results: [{ videoId: "v1" }], total: 1 },
            });

        const searchPromise = ytMusicService.search(
            "u1",
            "test query",
            "songs",
        );
        await jest.advanceTimersByTimeAsync(1000);
        await expect(searchPromise).resolves.toEqual({
            results: [{ videoId: "v1" }],
            total: 1,
        });
        expect(mockClient.post).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalled();

        mockClient.post.mockRejectedValueOnce({ response: { status: 400 } });
        await expect(
            ytMusicService.search("u1", "bad query", "songs"),
        ).rejects.toMatchObject({ response: { status: 400 } });
    });

    it("maps canonical search results for frontend contract usage", async () => {
        mockClient.post.mockResolvedValueOnce({
            data: {
                results: [
                    {
                        videoId: "vid-1",
                        title: "Song One",
                        artist: "Artist One",
                        album: { title: "Album One" },
                        duration_seconds: 201,
                        thumbnails: [{ url: "https://img/1.jpg" }],
                    },
                    {
                        videoId: "",
                        title: "Missing video id",
                    },
                ],
                total: 2,
            },
        });

        await expect(
            ytMusicService.searchCanonical("u1", "artist one", "songs"),
        ).resolves.toEqual({
            query: "artist one",
            filter: "songs",
            total: 2,
            results: [
                {
                    source: "youtube",
                    provider: "ytmusic",
                    providerTrackId: "vid-1",
                    title: "Song One",
                    artistName: "Artist One",
                    albumTitle: "Album One",
                    durationSec: 201,
                    thumbnailUrl: "https://img/1.jpg",
                    raw: expect.objectContaining({
                        videoId: "vid-1",
                        title: "Song One",
                    }),
                },
            ],
        });
    });

    it("handles browse request shapes", async () => {
        const album = { browseId: "album-1", thumbnails: [], tracks: [] };
        const artist = {
            channelId: "artist-1",
            thumbnails: [],
            songs: [],
            albums: [],
        };
        const song = { videoId: "video-12345", thumbnails: [], duration: 60 };
        mockClient.get
            .mockResolvedValueOnce({ data: album })
            .mockResolvedValueOnce({ data: artist })
            .mockResolvedValueOnce({ data: song });

        await expect(
            ytMusicService.getAlbum("u1", album.browseId),
        ).resolves.toEqual(album);
        await expect(
            ytMusicService.getArtist("u1", artist.channelId),
        ).resolves.toEqual(artist);
        await expect(
            ytMusicService.getSong("u1", song.videoId),
        ).resolves.toEqual(song);
    });

    it("retries stream info with quality", async () => {
        jest.useFakeTimers();
        mockClient.get
            .mockRejectedValueOnce({
                response: { status: 429, headers: { "retry-after": "1" } },
            })
            .mockResolvedValueOnce({
                data: {
                    videoId: "video-12345",
                    url: "https://stream",
                    content_type: "audio/webm",
                    duration: 100,
                    abr: 160,
                    acodec: "opus",
                    expires_at: 123,
                },
            });
        const streamInfoPromise = ytMusicService.getStreamInfo(
            "u1",
            "video-12345",
            "high",
        );
        await jest.advanceTimersByTimeAsync(1000);
        await expect(streamInfoPromise).resolves.toEqual(
            expect.objectContaining({ videoId: "video-12345", abr: 160 }),
        );
        expect(mockClient.get).toHaveBeenLastCalledWith("/stream/video-12345", {
            params: { user_id: "u1", quality: "high" },
            allowAbsoluteUrls: false,
            maxRedirects: 0,
            timeout: 30000,
            signal: expect.any(AbortSignal),
        });
    });

    it("keeps quality and range on the configured stream endpoint", async () => {
        mockClient.get.mockResolvedValueOnce({ data: { pipe: jest.fn() } });
        await ytMusicService.getStreamProxy(
            "u1",
            "video-12345",
            "low",
            "bytes=0-512",
        );
        expect(mockClient.get).toHaveBeenLastCalledWith("/proxy/video-12345", {
            maxRedirects: 0,
            allowAbsoluteUrls: false,
            params: { user_id: "u1", quality: "low" },
            headers: { Range: "bytes=0-512" },
            responseType: "stream",
            timeout: 120000,
        });
    });

    it("handles library requests", async () => {
        mockClient.get
            .mockResolvedValueOnce({ data: { songs: [{ id: "s1" }] } })
            .mockResolvedValueOnce({ data: { albums: [{ id: "a1" }] } });
        await expect(ytMusicService.getLibrarySongs("u1", 30)).resolves.toEqual(
            [{ id: "s1" }],
        );
        await expect(
            ytMusicService.getLibraryAlbums("u1", 30),
        ).resolves.toEqual([{ id: "a1" }]);
    });

    it.each(["short", "video/12345", "video-123456"])(
        "stops before opening an invalid stream ID %p",
        async (value) => {
            await expect(
                ytMusicService.getStreamProxy("u1", value),
            ).rejects.toThrow("youtubeVideoId");
            expect(mockClient.get).not.toHaveBeenCalled();
        },
    );

    it("passes cancellation to the stream proxy without returning request context", async () => {
        const data = Readable.from(["audio"]);
        const signal = new AbortController().signal;
        mockClient.get.mockResolvedValueOnce({
            status: 206,
            headers: {},
            data,
            config: { marker: "private-marker" },
        });
        const proxy = await ytMusicService.getStreamProxy(
            "u1",
            "video-12345",
            "low",
            "bytes=0-1",
            signal,
        );
        expect(mockClient.get.mock.calls[0][1].signal).toBe(signal);
        expect(Object.keys(proxy).sort()).toEqual([
            "data",
            "headers",
            "status",
        ]);
        expect(proxy.data).toBe(data);
        data.destroy();
    });

    it("closes rejected audio and preserves just the error status", async () => {
        const data = Readable.from(["body"]);
        const error = Object.assign(new Error("private-marker"), {
            response: {
                data,
                status: 451,
                headers: { marker: "private-marker" },
            },
        });
        mockClient.get.mockRejectedValueOnce(error);
        const result = await ytMusicService
            .getStreamProxy("u1", "video-12345")
            .catch((cause: unknown) => cause);
        expect(data.destroyed).toBe(true);
        expect(String(result)).not.toContain("private-marker");
        expect(result).toMatchObject({ response: { status: 451 } });
        expect(JSON.stringify(result)).toEqual(
            JSON.stringify({ response: { status: 451 } }),
        );
    });

    it("runs batch search and album matching with second-pass fallback", async () => {
        const searchBatchSpy = jest.spyOn(ytMusicService, "searchBatch");
        searchBatchSpy
            .mockResolvedValueOnce([
                {
                    results: [
                        {
                            videoId: "first-match",
                            title: "Track One",
                            artist: "Artist One",
                            type: "song",
                            duration_seconds: 199,
                        },
                    ],
                    total: 1,
                    error: null,
                },
                {
                    results: [],
                    total: 0,
                    error: null,
                },
            ])
            .mockResolvedValueOnce([
                {
                    results: [
                        {
                            videoId: "second-match",
                            title: "Track Two",
                            artists: ["Artist Two"],
                            album: { name: "Album Two" },
                            type: "song",
                            duration: "03:20",
                        },
                    ],
                    total: 1,
                    error: null,
                },
            ]);

        const matches = await ytMusicService.findMatchesForAlbum("u1", [
            {
                artist: "Artist One (feat. X)",
                title: "Track One [Live]",
                albumTitle: "Album One",
                duration: 200,
            },
            {
                artist: "Artist Two",
                title: "Track Two",
                albumTitle: "Album Two",
                duration: 200,
            },
        ]);

        expect(matches).toEqual([
            {
                videoId: "first-match",
                title: "Track One",
                artist: "Artist One",
                duration: 199,
            },
            {
                videoId: "second-match",
                title: "Track Two",
                artist: "Artist Two",
                album: "Album Two",
                duration: 200,
            },
        ]);

        expect(searchBatchSpy).toHaveBeenCalledTimes(2);
        const firstBatchQueries = searchBatchSpy.mock.calls[0]?.[1];
        expect(firstBatchQueries).toEqual([
            { query: "Artist One Track One", filter: "songs", limit: 6 },
            { query: "Artist Two Track Two", filter: "songs", limit: 6 },
        ]);
        const fallbackQueries = searchBatchSpy.mock.calls[1]?.[1];
        expect(fallbackQueries).toEqual([
            { query: "Artist Two Track Two Album Two", limit: 8 },
        ]);
    });

    it("bounds hostile match text before stripping parenthesized tags", async () => {
        const searchSpy = jest
            .spyOn(ytMusicService, "search")
            .mockResolvedValue({ results: [], total: 0 } as any);
        const hostileArtist = " ".repeat(200_000) + "x";
        const started = Date.now();

        await expect(
            ytMusicService.findMatchForTrack("u1", hostileArtist, "Song Title"),
        ).resolves.toBeNull();

        expect(Date.now() - started).toBeLessThan(1_000);
        expect(searchSpy).toHaveBeenCalled();
        for (const call of searchSpy.mock.calls) {
            expect(call[1].length).toBeLessThanOrEqual(
                1_024 + " Song Title".length,
            );
        }
        searchSpy.mockRestore();
    });

    it("falls back to individual matching when batch search fails", async () => {
        jest.spyOn(ytMusicService, "searchBatch").mockRejectedValueOnce({
            response: { status: 400 },
        });
        const first = {
            videoId: "m1",
            artist: "A1",
            title: "Song One",
            duration: 210,
        };
        mockClient.post.mockResolvedValueOnce({
            data: { results: [first], total: 1 },
        });
        for (let i = 0; i < 3; i++)
            mockClient.post.mockResolvedValueOnce({
                data: { results: [], total: 0 },
            });

        const result = await ytMusicService.findMatchesForAlbum("u1", [
            { artist: "A1", title: "Song One", albumTitle: "ALB1" },
            { artist: "A2", title: "Song Two", albumTitle: "ALB2" },
        ]);

        expect(result).toEqual([
            { videoId: "m1", title: "Song One", artist: "A1", duration: 210 },
            null,
        ]);
        expect(
            mockClient.post.mock.calls.map(([, payload]) => payload.query),
        ).toEqual([
            "A1 Song One",
            "A2 Song Two",
            "A2 Song Two",
            "A2 Song Two ALB2",
        ]);
    });

    it("prefers the exact recording to a karaoke result", async () => {
        const searchSpy = jest.spyOn(ytMusicService, "search");
        searchSpy.mockResolvedValueOnce({
            results: [
                {
                    videoId: "good",
                    title: "Song Title",
                    artist: "Exact Artist",
                    duration_seconds: 201,
                    type: "song",
                },
                {
                    videoId: "bad-karaoke",
                    title: "Song Title Karaoke",
                    artist: "Exact Artist",
                    duration_seconds: 201,
                    type: "song",
                },
            ],
            total: 2,
        });

        await expect(
            ytMusicService.findMatchForTrack(
                "u1",
                "Exact Artist",
                "Song Title",
                "Album X",
                200,
            ),
        ).resolves.toEqual({
            videoId: "good",
            title: "Song Title",
            artist: "Exact Artist",
            duration: 201,
        });
        expect(searchSpy).toHaveBeenCalledTimes(1);
    });

    it("adds album context after a rejected filter and an unrelated hit", async () => {
        const searchSpy = jest.spyOn(ytMusicService, "search");
        searchSpy
            .mockRejectedValueOnce({ response: { status: 400 } })
            .mockResolvedValueOnce({
                results: [
                    { videoId: "wrong", title: "Not It", artist: "Other" },
                ],
                total: 1,
            })
            .mockResolvedValueOnce({
                results: [
                    {
                        videoId: "third-try",
                        title: "Final Song",
                        artists: ["Right Artist"],
                        duration: "03:45",
                        type: "song",
                        album: "Final Album",
                    },
                ],
                total: 1,
            });

        await expect(
            ytMusicService.findMatchForTrack(
                "u1",
                "Right Artist",
                "Final Song",
                "Final Album",
                225,
            ),
        ).resolves.toEqual({
            videoId: "third-try",
            title: "Final Song",
            artist: "Right Artist",
            album: "Final Album",
            duration: 225,
        });
        expect(searchSpy).toHaveBeenCalledTimes(3);
    });

    it("stops after two misses when no album is available", async () => {
        const searchSpy = jest.spyOn(ytMusicService, "search");
        searchSpy
            .mockResolvedValueOnce({
                results: [
                    {
                        videoId: "unrelated-1",
                        title: "Completely Different",
                        artist: "Another Artist",
                        type: "song",
                        duration_seconds: 400,
                    },
                    {
                        videoId: "unrelated-2",
                        title: "Also Different",
                        artist: "Not Artist",
                        type: "song",
                        duration_seconds: 420,
                    },
                ],
                total: 2,
            })
            .mockResolvedValueOnce({
                results: [
                    {
                        videoId: "unrelated-3",
                        title: "Wrong Song",
                        artist: "Someone Else",
                        type: "song",
                        duration_seconds: 500,
                    },
                ],
                total: 1,
            });

        await expect(
            ytMusicService.findMatchForTrack(
                "u1",
                "Artist",
                "Love Song",
                undefined,
                200,
            ),
        ).resolves.toBeNull();
        expect(searchSpy).toHaveBeenCalledTimes(2);
    });

    it("parses numeric candidate duration values when duration_seconds is absent", async () => {
        const searchSpy = jest.spyOn(ytMusicService, "search");
        searchSpy.mockResolvedValueOnce({
            results: [
                {
                    videoId: "dur-num",
                    title: "Exact Track",
                    artist: "Exact Artist",
                    duration: 212,
                    type: "song",
                },
            ],
            total: 1,
        });

        await expect(
            ytMusicService.findMatchForTrack(
                "u1",
                "Exact Artist",
                "Exact Track",
                undefined,
                210,
            ),
        ).resolves.toEqual({
            videoId: "dur-num",
            title: "Exact Track",
            artist: "Exact Artist",
            duration: 212,
        });
    });

    it("applies jittered exponential backoff when Retry-After header is missing", async () => {
        jest.useFakeTimers();
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
        mockClient.post
            .mockRejectedValueOnce({ response: { status: 500 } })
            .mockResolvedValueOnce({
                data: { results: [{ videoId: "v1" }], total: 1 },
            });

        const searchPromise = ytMusicService.search("u1", "timeoutless");

        await jest.advanceTimersByTimeAsync(750);
        await expect(searchPromise).resolves.toEqual({
            results: [{ videoId: "v1" }],
            total: 1,
        });
        expect(mockClient.post).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalled();
        expect(logger.warn).toHaveBeenLastCalledWith("Retrying sidecar read", {
            operation: "search",
            status: 500,
            attempt: 1,
            delayMs: 750,
        });
        randomSpy.mockRestore();
    });

    it("retries on retryable network errors such as ECONNRESET", async () => {
        jest.useFakeTimers();
        const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0.5);
        mockClient.post
            .mockRejectedValueOnce({ code: "ECONNRESET" })
            .mockResolvedValueOnce({
                data: { results: [{ videoId: "v2" }], total: 1 },
            });

        const searchPromise = ytMusicService.search("u1", "network-flaky");
        await jest.advanceTimersByTimeAsync(1000);
        await expect(searchPromise).resolves.toEqual({
            results: [{ videoId: "v2" }],
            total: 1,
        });
        expect(mockClient.post).toHaveBeenCalledTimes(2);
        randomSpy.mockRestore();
    });

    it("keeps unmatched tracks as null when fallback batch search fails", async () => {
        const searchBatchSpy = jest
            .spyOn(ytMusicService, "searchBatch")
            .mockResolvedValueOnce([
                {
                    results: [
                        {
                            videoId: "first",
                            title: "Track One",
                            artist: "Artist One",
                            type: "song",
                            duration_seconds: 190,
                        },
                    ],
                    total: 1,
                    error: null,
                },
                {
                    results: [],
                    total: 0,
                    error: null,
                },
            ])
            .mockRejectedValueOnce(new Error("fallback failed"));

        const tracks = [
            { artist: "Artist One", title: "Track One" },
            { artist: "Artist Two", title: "Track Two" },
        ];

        const result = await ytMusicService.findMatchesForAlbum("u1", tracks);
        expect(result).toEqual([
            {
                videoId: "first",
                title: "Track One",
                artist: "Artist One",
                duration: 190,
            },
            null,
        ]);
        expect(searchBatchSpy).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledWith(
            "Batch fallback search failed",
        );
    });

    it("does not take an equal song of another artist", async () => {
        const song = (artist: string, artists = [artist]) => ({
            videoId: "glass",
            title: "Glass Tide",
            artist,
            artists,
            album: "Shorelines",
            duration_seconds: 200,
            type: "song",
        });
        const find = (artist: string, ...results: object[]) => {
            jest.spyOn(ytMusicService, "search").mockResolvedValue({
                results,
            } as never);
            return ytMusicService.findMatchForTrack(
                "u1",
                artist,
                "Glass Tide",
                "Shorelines",
                200,
            );
        };

        await expect(
            find("The Lanterns", song("The Harbors")),
        ).resolves.toBeNull();
        await expect(
            find("The Lanterns", song("Lanterns")),
        ).resolves.toMatchObject({ artist: "Lanterns" });
        // The search text has no "&", so it cannot tell the two names apart.
        await expect(
            find("Mira & Dex Orlo", song("Juno", ["Juno", "Mira"])),
        ).resolves.toMatchObject({ videoId: "glass" });
    });

    it("rejects ambiguous best candidates when top score confidence spread is too small", () => {
        const scoreSpy = jest
            .spyOn(ytMusicService as any, "scoreCandidate")
            .mockReturnValueOnce(0.63)
            .mockReturnValueOnce(0.6);

        const winner = (ytMusicService as any).selectBestCandidate(
            {
                artist: "Artist",
                title: "Ambiguous Title",
            },
            [
                {
                    videoId: "first",
                    title: "Ambiguous Title",
                    artist: "Artist",
                },
                {
                    videoId: "second",
                    title: "Ambiguous Title",
                    artist: "Artist",
                },
            ],
        );

        expect(winner).toBeNull();
        expect(scoreSpy).toHaveBeenCalledTimes(2);
    });

    it("logs a warning when third-track matching attempt fails and returns null", async () => {
        const searchSpy = jest.spyOn(ytMusicService, "search");
        searchSpy
            .mockResolvedValueOnce({ results: [], total: 0 })
            .mockResolvedValueOnce({ results: [], total: 0 })
            .mockRejectedValueOnce({ response: { status: 400 } });

        await expect(
            ytMusicService.findMatchForTrack("u1", "Artist", "Song", "Album"),
        ).resolves.toBeNull();
        expect(logger.warn).toHaveBeenCalledWith(
            "All track search attempts failed",
        );
    });

    it("passes a requested result count to the search sidecar", async () => {
        mockClient.post.mockResolvedValueOnce({
            data: { results: [], total: 0 },
        });

        await ytMusicService.searchCanonical("u1", "song", "songs", {
            limit: 60,
        });

        expect(mockClient.post).toHaveBeenLastCalledWith(
            "/search",
            { query: "song", filter: "songs", limit: 60 },
            expect.objectContaining({ params: { user_id: "u1" } }),
        );
    });

    it.each([
        ["Heroes", "studio"],
        ["Heroes (Live)", "live"],
        ["Heroes [Live]", "live"],
    ])("prefers the asked version for %s", async (title, videoId) => {
        const song = { artist: "David Bowie", duration: 370 };
        const live = { ...song, videoId: "live", title: "Heroes (Live)" };
        const studio = { ...song, videoId: "studio", title: "Heroes" };
        const results = videoId === "live" ? [studio, live] : [live, studio];
        jest.spyOn(ytMusicService, "searchBatch").mockResolvedValueOnce([
            { results, total: 2, error: null },
        ] as never);

        const [match] = await ytMusicService.findMatchesForAlbum("u1", [
            { artist: "David Bowie", title },
        ]);

        expect(match?.videoId).toBe(videoId);
    });

    it.each([
        ["Song (A Remix)", "a"],
        ["Song (B Remix)", "b"],
        ["Song [B Remix]", "b"],
        ["Song (C Remix)", "c"],
        ["Song", "plain"],
        ["Song (Clean)", "clean"],
        ["Song (Alternate Take)", "alternate"],
        ["Song (Take 2)", "take2"],
        ["Song (Demo)", "demo"],
        ["Song (Club Mix)", "club"],
        ["Song (Radio Mix)", "radio"],
    ])("tells remixes apart for %s", async (title, videoId) => {
        const song = { artist: "Artist", duration: 200 };
        const a = { ...song, videoId: "a", title: "Song (A Remix)" };
        const b = { ...song, videoId: "b", title: "Song (B Remix)" };
        const c = { ...song, videoId: "c", title: "Song - C Remix" };
        const club = { ...song, videoId: "club", title: "Song (Club Mix)" };
        const radio = { ...song, videoId: "radio", title: "Song (Radio Mix)" };
        const plain = { ...song, videoId: "plain", title: "Song" };
        const clean = { ...song, videoId: "clean", title: "Song (Clean)" };
        const others = ["Alternate Take", "Take 1", "Take 2", "Demo"].map(
            (label) => ({
                ...song,
                videoId: label.toLowerCase().replace(/ take$| /g, ""),
                title: `Song (${label})`,
            }),
        );
        const all = [...others, a, b, c, club, radio, plain, clean];
        for (const results of [all, [...all].reverse()]) {
            jest.spyOn(ytMusicService, "searchBatch").mockResolvedValueOnce([
                { results, total: 2, error: null },
            ] as never);
            const [match] = await ytMusicService.findMatchesForAlbum("u1", [
                { artist: "Artist", title },
            ]);
            expect(match?.videoId).toBe(videoId);
        }
    });

    it.each(["Song - Clean", "Song (feat. B - Clean Version)"])(
        "finds a clean version written as %s",
        async (cleanTitle) => {
            const song = { artist: "Artist", duration: 200 };
            const rows = [
                { ...song, videoId: "plain", title: "Song" },
                { ...song, videoId: "guest", title: "Song (ft. Clean Bandit)" },
                { ...song, videoId: "clean", title: cleanTitle },
            ];
            for (const results of [rows, [...rows].reverse()]) {
                jest.spyOn(ytMusicService, "searchBatch").mockResolvedValueOnce(
                    [{ results, total: 3, error: null }] as never,
                );
                const [match] = await ytMusicService.findMatchesForAlbum("u1", [
                    { artist: "Artist", title: "Song (Clean)" },
                ]);
                expect(match?.videoId).toBe("clean");
            }
        },
    );

    it.each(["2017 Remaster", "Album Version"])(
        "prefers the %s to other recordings",
        async (edition) => {
            const song = { artist: "David Bowie", duration: 370 };
            const rows = [
                { ...song, videoId: "live", title: "Heroes (Live)" },
                { ...song, videoId: "remaster", title: `Heroes (${edition})` },
                { ...song, videoId: "demo", title: "Heroes (Demo)" },
            ];
            for (const results of [rows, [...rows].reverse()]) {
                jest.spyOn(ytMusicService, "searchBatch").mockResolvedValueOnce(
                    [{ results, total: 2, error: null }] as never,
                );
                const [match] = await ytMusicService.findMatchesForAlbum("u1", [
                    { artist: "David Bowie", title: "Heroes" },
                ]);
                expect(match?.videoId).toBe("remaster");
            }
        },
    );

    it("limits the title before it looks for versions", async () => {
        const song = { artist: "Artist", duration: 200 };
        jest.spyOn(ytMusicService, "searchBatch").mockResolvedValueOnce([
            {
                results: [{ ...song, videoId: "v", title: "Song" }],
                total: 1,
                error: null,
            },
        ] as never);
        const started = Date.now();
        await ytMusicService.findMatchesForAlbum("u1", [
            { artist: "Artist", title: "Song" + " - (clean".repeat(80_000) },
        ]);
        expect(Date.now() - started).toBeLessThan(1_000);
    });

    it("keeps the version when it looks up one song", async () => {
        const song = { artist: "Artist", duration: 200 };
        const search = jest.spyOn(ytMusicService, "search").mockResolvedValue({
            results: [
                { ...song, videoId: "studio", title: "Song" },
                { ...song, videoId: "live", title: "Song (Live)" },
            ],
            total: 2,
        } as never);

        await expect(
            ytMusicService.findMatchForTrack("u1", "Artist", "Song [Live]"),
        ).resolves.toMatchObject({ videoId: "live" });
        search.mockRestore();
    });
});
