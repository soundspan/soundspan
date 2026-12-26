import axios from "axios";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { imageProviderService } from "../imageProvider";
import { musicBrainzService } from "../musicbrainz";
import { rateLimiter } from "../rateLimiter";
import { coverArtService } from "../coverArt";
import { deezerService } from "../deezer";

jest.mock("axios");

jest.mock("../rateLimiter", () => ({
    rateLimiter: {
        execute: jest.fn(async (_key: string, fn: () => Promise<unknown>) =>
            fn(),
        ),
    },
}));

jest.mock("../imageProvider", () => ({
    imageProviderService: {
        getAlbumCover: jest.fn(),
    },
}));

jest.mock("../musicbrainz", () => ({
    ...jest.requireActual("../musicbrainz"),
    musicBrainzService: {
        getReleaseGroup: jest.fn(),
        extractPrimaryArtist: jest.fn(),
    },
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../../utils/redis", () => ({
    redisClient: {
        get: jest.fn(),
        setEx: jest.fn(),
        del: jest.fn(),
    },
}));

const mockAxiosGet = axios.get as jest.Mock;
const mockRedisGet = redisClient.get as jest.Mock;
const mockRedisSetEx = redisClient.setEx as jest.Mock;
const mockRedisDel = redisClient.del as jest.Mock;
const mockLoggerError = logger.error as jest.Mock;
const mockLoggerWarn = logger.warn as jest.Mock;
const mockRateLimiterExecute = rateLimiter.execute as jest.Mock;
const mockImageProviderGetAlbumCover =
    imageProviderService.getAlbumCover as jest.Mock;
const mockMusicBrainzGetReleaseGroup =
    musicBrainzService.getReleaseGroup as jest.Mock;
const mockMusicBrainzExtractPrimaryArtist =
    musicBrainzService.extractPrimaryArtist as jest.Mock;

describe("deezerService", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRedisGet.mockResolvedValue(null);
        mockRedisSetEx.mockResolvedValue("OK");
        mockRedisDel.mockResolvedValue(1);
        mockRateLimiterExecute.mockImplementation(
            async (_key: string, fn: () => Promise<unknown>) => fn(),
        );
        mockImageProviderGetAlbumCover.mockResolvedValue(null);
        mockMusicBrainzGetReleaseGroup.mockResolvedValue(null);
        mockMusicBrainzExtractPrimaryArtist.mockReturnValue("Unknown Artist");
    });

    it("routes Deezer HTTP requests through the shared limiter", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [] } });

        await deezerService.getArtistImage("Limited Artist");

        expect(mockRateLimiterExecute).toHaveBeenCalledWith(
            "deezer",
            expect.any(Function),
        );
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    it("serves artist image from cache and cache-miss API with fallback image fields", async () => {
        mockRedisGet.mockResolvedValueOnce("https://cache.example/a.jpg");
        await expect(deezerService.getArtistImage("Artist A")).resolves.toBe(
            "https://cache.example/a.jpg",
        );
        expect(mockAxiosGet).not.toHaveBeenCalled();

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Artist B",
                        picture_xl: null,
                        picture_big: "https://api.example/b-big.jpg",
                    },
                ],
            },
        });
        await expect(deezerService.getArtistImage("Artist B")).resolves.toBe(
            "https://api.example/b-big.jpg",
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "deezer:artist:artist b",
            86400,
            "https://api.example/b-big.jpg",
        );

        mockAxiosGet.mockRejectedValueOnce(new Error("artist lookup failed"));
        await expect(
            deezerService.getArtistImage("Artist C"),
        ).resolves.toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Deezer artist image error for Artist C:",
            "artist lookup failed",
        );
    });

    it("handles strict artist image matching with empty input, exact match, and miss", async () => {
        await expect(
            deezerService.getArtistImageStrict("   "),
        ).resolves.toBeNull();
        expect(mockAxiosGet).not.toHaveBeenCalled();

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "The Ghost Inside",
                        picture_xl: "https://img/the-ghost.jpg",
                    },
                    { name: "GHOST", picture_xl: "https://img/ghost.jpg" },
                ],
            },
        });
        await expect(deezerService.getArtistImageStrict("ghost")).resolves.toBe(
            "https://img/ghost.jpg",
        );
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "deezer:artist-strict:ghost",
            86400,
            "https://img/ghost.jpg",
        );

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Ghostface",
                        picture_xl: "https://img/ghostface.jpg",
                    },
                ],
            },
        });
        await expect(
            deezerService.getArtistImageStrict("ghost"),
        ).resolves.toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "deezer:artist-strict:ghost",
            86400,
            "null",
        );
    });

    it("strictly matches canonical accent, punctuation, and conjunction variants", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Beyonce and Jay-Z",
                        picture_xl: "https://img/canonical.jpg",
                    },
                ],
            },
        });

        await expect(
            deezerService.getArtistImageStrict("Beyoncé & Jay Z"),
        ).resolves.toBe("https://img/canonical.jpg");
    });

    it("returns album cover and preview URL with best match logic and error fallback", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        title: "Not Exact",
                        artist: { name: "Other" },
                        cover_xl: "https://img/not-exact.jpg",
                    },
                    {
                        title: "Album X",
                        artist: { name: "Artist X" },
                        cover_medium: "https://img/exact-medium.jpg",
                    },
                ],
            },
        });
        await expect(
            deezerService.getAlbumCover("Artist X", "Album X"),
        ).resolves.toBe("https://img/exact-medium.jpg");

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [{ preview: "https://preview/p.mp3" }],
            },
        });
        await expect(
            deezerService.getTrackPreview("Artist X", "Track X"),
        ).resolves.toBe("https://preview/p.mp3");

        mockAxiosGet.mockRejectedValueOnce(new Error("preview failed"));
        await expect(
            deezerService.getTrackPreview("Artist Y", "Track Y"),
        ).resolves.toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Deezer track preview error for Artist Y - Track Y:",
            "preview failed",
        );
    });

    it("falls back to loose album search when structured query misses punctuation-heavy titles", async () => {
        mockAxiosGet
            .mockResolvedValueOnce({ data: { data: [] } })
            .mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            title: "Speak Now (Taylor's Version)",
                            artist: { name: "Taylor Swift" },
                            cover_xl: "https://img/speak-now-tv.jpg",
                        },
                        {
                            title: "Speak Now (Deluxe Edition)",
                            artist: { name: "Taylor Swift" },
                            cover_xl: "https://img/speak-now-deluxe.jpg",
                        },
                    ],
                },
            });

        await expect(
            deezerService.getAlbumCover(
                "Taylor Swift",
                "Speak Now (Taylor's Version)",
            ),
        ).resolves.toBe("https://img/speak-now-tv.jpg");

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet.mock.calls[0]?.[1]?.params?.q).toBe(
            'artist:"Taylor Swift" album:"Speak Now (Taylor\'s Version)"',
        );
        expect(mockAxiosGet.mock.calls[1]?.[1]?.params?.q).toBe(
            "Taylor Swift Speak Now (Taylor's Version)",
        );
    });

    it.each([
        ["backslashes", String.raw`Artist\Name`, String.raw`Artist\\Name`],
        ["double quotes", 'Artist "Name"', String.raw`Artist \"Name\"`],
        [
            "backslash-quote combinations",
            String.raw`Artist\"Name"`,
            String.raw`Artist\\\"Name\"`,
        ],
    ])("escapes Deezer query phrase %s safely", (_case, input, expected) => {
        expect((deezerService as any).escapeDeezerQueryPhrase(input)).toBe(
            expected,
        );
    });

    it("drops empty album-title variants after descriptor stripping", () => {
        const variants = (deezerService as any).buildAlbumTitleVariants(
            " (Deluxe Edition) ",
        ) as string[];

        expect(variants).toEqual(["(Deluxe Edition)"]);
        expect(variants).not.toContain("");
    });

    it("resolves track album from cache, API, and malformed cache paths", async () => {
        mockRedisGet.mockResolvedValueOnce(
            '{"albumName":"Cached Album","albumId":"123"}',
        );
        await expect(
            deezerService.getTrackAlbum("Artist", "Track"),
        ).resolves.toEqual({ albumName: "Cached Album", albumId: "123" });
        expect(mockAxiosGet).not.toHaveBeenCalled();

        mockRedisGet.mockResolvedValueOnce("{bad-json");
        await expect(
            deezerService.getTrackAlbum("Artist", "Track"),
        ).resolves.toBeNull();

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        artist: { name: "Artist Exact" },
                        album: { title: "Album Exact", id: 777 },
                    },
                    {
                        artist: { name: "Someone Else" },
                        album: { title: "Album Else", id: 888 },
                    },
                ],
            },
        });
        await expect(
            deezerService.getTrackAlbum("Artist Exact", "Track (feat. Guest)"),
        ).resolves.toEqual({ albumName: "Album Exact", albumId: "777" });
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "https://api.deezer.com/search/track",
            expect.objectContaining({
                params: {
                    q: "Artist Exact Track",
                    limit: 5,
                },
            }),
        );

        mockAxiosGet.mockResolvedValueOnce({ data: { data: [] } });
        await expect(
            deezerService.getTrackAlbum("No Artist", "No Track"),
        ).resolves.toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "deezer:track-album:no artist:no track",
            86400,
            "null",
        );

        mockAxiosGet.mockRejectedValueOnce(new Error("track album failed"));
        await expect(
            deezerService.getTrackAlbum("Err Artist", "Err Track"),
        ).resolves.toBeNull();
    });

    it("parses Deezer URLs for playlist/album/track and rejects non-matching URLs", () => {
        expect(
            deezerService.parseUrl("https://www.deezer.com/playlist/123"),
        ).toEqual({
            type: "playlist",
            id: "123",
        });
        expect(
            deezerService.parseUrl("https://www.deezer.com/us/album/456"),
        ).toEqual({
            type: "album",
            id: "456",
        });
        expect(
            deezerService.parseUrl("https://www.deezer.com/track/789"),
        ).toEqual({
            type: "track",
            id: "789",
        });
        expect(
            deezerService.parseUrl("https://example.com/not-deezer"),
        ).toBeNull();
    });

    it("maps a playlist and its tracks and returns null on errors", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                id: 100,
                title: "Playlist 100",
                description: "desc",
                creator: { name: "Curator" },
                picture_medium: "https://img/p100.jpg",
                nb_tracks: 2,
                public: false,
                tracks: {
                    data: [
                        {
                            id: 1,
                            title: "Track 1",
                            artist: { name: "Artist 1", id: 11 },
                            album: {
                                title: "Album 1",
                                id: 21,
                                cover_medium: "https://img/a1.jpg",
                            },
                            duration: 180,
                            preview: "https://prev/1.mp3",
                        },
                    ],
                },
            },
        });
        await expect(deezerService.getPlaylist("100")).resolves.toEqual(
            expect.objectContaining({
                id: "100",
                title: "Playlist 100",
                creator: "Curator",
                trackCount: 2,
                isPublic: false,
                tracks: [
                    expect.objectContaining({
                        deezerId: "1",
                        artist: "Artist 1",
                        durationMs: 180000,
                    }),
                ],
            }),
        );

        mockAxiosGet.mockResolvedValueOnce({
            data: { error: { message: "not found" } },
        });
        await expect(deezerService.getPlaylist("404")).resolves.toBeNull();

        mockAxiosGet.mockRejectedValueOnce(new Error("playlist failed"));
        await expect(deezerService.getPlaylist("500")).resolves.toBeNull();
    });

    it("falls back through artist image sizes and propagates missing values", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Artist One",
                        picture_xl: null,
                        picture_big: null,
                        picture_medium: "https://img/artist-medium.jpg",
                    },
                ],
            },
        });

        await expect(deezerService.getArtistImage("Artist One")).resolves.toBe(
            "https://img/artist-medium.jpg",
        );
    });

    it("returns null album cover from cache without issuing Deezer requests", async () => {
        mockRedisGet.mockResolvedValueOnce("null");

        await expect(
            deezerService.getAlbumCover("Cached Artist", "Cached Album"),
        ).resolves.toBeNull();
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("returns cached track preview null without making a Deezer request", async () => {
        mockRedisGet.mockResolvedValueOnce("null");

        await expect(
            deezerService.getTrackPreview("Cached Artist", "Cached Track"),
        ).resolves.toBeNull();
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("maps playlist response fields with image/count fallbacks", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                id: 20,
                title: "Playlist Fallback",
                description: null,
                creator: null,
                picture: "https://img/playlist-picture.jpg",
                tracks: {
                    data: [
                        {
                            id: 1,
                            title: "Track A",
                            artist: { name: "Artist", id: 11 },
                            album: {
                                title: "Album A",
                                id: 22,
                                cover: "https://img/album-cover.jpg",
                            },
                            duration: 121,
                        },
                        {
                            id: 2,
                            title: "Track B",
                            artist: null,
                            album: null,
                            duration: 0,
                            preview: null,
                        },
                    ],
                },
            },
        });

        await expect(deezerService.getPlaylist("20")).resolves.toEqual({
            id: "20",
            title: "Playlist Fallback",
            description: null,
            creator: "Unknown",
            imageUrl: "https://img/playlist-picture.jpg",
            trackCount: 2,
            tracks: [
                {
                    deezerId: "1",
                    title: "Track A",
                    artist: "Artist",
                    artistId: "11",
                    album: "Album A",
                    albumId: "22",
                    durationMs: 121000,
                    previewUrl: null,
                    coverUrl: "https://img/album-cover.jpg",
                },
                {
                    deezerId: "2",
                    title: "Track B",
                    artist: "Unknown Artist",
                    artistId: "",
                    album: "Unknown Album",
                    albumId: "",
                    durationMs: 0,
                    previewUrl: null,
                    coverUrl: null,
                },
            ],
            isPublic: true,
        });
    });

    describe("scoreAlbumCandidate (via getAlbumCover)", () => {
        it("scores exact artist + exact album >= 200", async () => {
            mockAxiosGet.mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            title: "Nevermind",
                            artist: { name: "Nirvana" },
                            cover_xl: "https://img/nevermind.jpg",
                        },
                    ],
                },
            });
            // Exact match should be found on first query and return immediately
            await expect(
                deezerService.getAlbumCover("Nirvana", "Nevermind"),
            ).resolves.toBe("https://img/nevermind.jpg");
            // Early exit: only one query made (score >= 200)
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });

        it("scores exact artist + partial album = 140", async () => {
            mockAxiosGet.mockResolvedValue({
                data: {
                    data: [
                        {
                            title: "Nevermind (Deluxe Edition)",
                            artist: { name: "Nirvana" },
                            cover_big: "https://img/nevermind-deluxe.jpg",
                        },
                    ],
                },
            });
            // "Nevermind (Deluxe Edition)" contains "Nevermind" → partial album (40)
            // "Nirvana" exact match → 100. Total = 140 < 200, so all queries run
            const result = await deezerService.getAlbumCover(
                "Nirvana",
                "Nevermind",
            );
            expect(result).toBe("https://img/nevermind-deluxe.jpg");
        });

        it("scores partial artist + exact album = 125", async () => {
            mockAxiosGet.mockResolvedValue({
                data: {
                    data: [
                        {
                            title: "Album Z",
                            artist: { name: "DJ Artist Z Extended" },
                            cover_medium: "https://img/album-z.jpg",
                        },
                    ],
                },
            });
            // "DJ Artist Z Extended" contains normalized "artistz" → partial (25)
            // "Album Z" exact match → 100. Total = 125
            const result = await deezerService.getAlbumCover(
                "Artist Z",
                "Album Z",
            );
            expect(result).toBe("https://img/album-z.jpg");
        });

        it("scores zero for no artist match + no album match", async () => {
            mockAxiosGet.mockResolvedValue({
                data: {
                    data: [
                        {
                            title: "Completely Different",
                            artist: { name: "Unrelated" },
                            cover_xl: "https://img/unrelated.jpg",
                        },
                    ],
                },
            });
            // Score 0 — still selected as best because it's the only candidate
            const result = await deezerService.getAlbumCover(
                "Artist X",
                "Album X",
            );
            expect(result).toBe("https://img/unrelated.jpg");
        });

        it("returns NEGATIVE_INFINITY score for empty candidate (no cover)", async () => {
            mockAxiosGet.mockResolvedValue({
                data: {
                    data: [
                        {
                            title: "",
                            artist: { name: "" },
                        },
                    ],
                },
            });
            // Empty title/artist → NEGATIVE_INFINITY, no bestMatch
            const result = await deezerService.getAlbumCover("Artist", "Album");
            expect(result).toBeNull();
        });

        it("returns NEGATIVE_INFINITY score for missing artist.name", async () => {
            mockAxiosGet.mockResolvedValue({
                data: {
                    data: [{ title: "Good Album", artist: {} }],
                },
            });
            const result = await deezerService.getAlbumCover(
                "Artist",
                "Good Album",
            );
            expect(result).toBeNull();
        });
    });

    describe("buildAlbumTitleVariants (via multi-query search)", () => {
        it("generates single variant for plain title", async () => {
            mockAxiosGet.mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            title: "Simple",
                            artist: { name: "Artist" },
                            cover_xl: "https://img/simple.jpg",
                        },
                    ],
                },
            });
            await deezerService.getAlbumCover("Artist", "Simple");
            // Plain title → only 2 queries: structured + loose (1 variant)
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
            expect(mockAxiosGet.mock.calls[0]?.[1]?.params?.q).toBe(
                'artist:"Artist" album:"Simple"',
            );
        });

        it("strips bracketed descriptors for variant generation", async () => {
            // First structured query with full title → miss
            // Second loose query with full title → miss
            // Third structured query with stripped title → miss
            // Fourth loose query with stripped title → hit
            mockAxiosGet
                .mockResolvedValueOnce({ data: { data: [] } })
                .mockResolvedValueOnce({ data: { data: [] } })
                .mockResolvedValueOnce({ data: { data: [] } })
                .mockResolvedValueOnce({
                    data: {
                        data: [
                            {
                                title: "Speak Now",
                                artist: { name: "Taylor Swift" },
                                cover_xl: "https://img/speak-now.jpg",
                            },
                        ],
                    },
                });

            await deezerService.getAlbumCover(
                "Taylor Swift",
                "Speak Now [Deluxe]",
            );
            expect(mockAxiosGet).toHaveBeenCalledTimes(4);
            // The third query should be the structured query with the stripped title
            expect(mockAxiosGet.mock.calls[2]?.[1]?.params?.q).toBe(
                'artist:"Taylor Swift" album:"Speak Now"',
            );
        });

        it("strips (Remastered) bracketed content", async () => {
            mockAxiosGet
                .mockResolvedValueOnce({ data: { data: [] } })
                .mockResolvedValueOnce({ data: { data: [] } })
                .mockResolvedValueOnce({
                    data: {
                        data: [
                            {
                                title: "OK Computer",
                                artist: { name: "Radiohead" },
                                cover_xl: "https://img/ok-computer.jpg",
                            },
                        ],
                    },
                });

            await deezerService.getAlbumCover(
                "Radiohead",
                "OK Computer (Remastered)",
            );
            // Third query should use the stripped variant
            expect(mockAxiosGet.mock.calls[2]?.[1]?.params?.q).toBe(
                'artist:"Radiohead" album:"OK Computer"',
            );
        });
    });

    describe("multi-query album search", () => {
        it("first query misses, second query hits", async () => {
            mockAxiosGet
                .mockResolvedValueOnce({ data: { data: [] } })
                .mockResolvedValueOnce({
                    data: {
                        data: [
                            {
                                title: "Album Hit",
                                artist: { name: "Artist Hit" },
                                cover_xl: "https://img/hit.jpg",
                            },
                        ],
                    },
                });

            const result = await deezerService.getAlbumCover(
                "Artist Hit",
                "Album Hit",
            );
            expect(result).toBe("https://img/hit.jpg");
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        });

        it("early-exits on score >= 200 (exact match)", async () => {
            // Mock returns exact match on first query
            mockAxiosGet.mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            title: "Exact Album",
                            artist: { name: "Exact Artist" },
                            cover_xl: "https://img/exact.jpg",
                        },
                    ],
                },
            });

            await deezerService.getAlbumCover("Exact Artist", "Exact Album");
            // Should stop after first query since score >= 200
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });

        it("returns null when all queries miss with empty results", async () => {
            mockAxiosGet.mockResolvedValue({ data: { data: [] } });

            const result = await deezerService.getAlbumCover(
                "Unknown Artist",
                "Unknown Album",
            );
            expect(result).toBeNull();
        });

        it("treats missing Deezer album arrays as empty and continues fallback queries", async () => {
            mockAxiosGet
                .mockResolvedValueOnce({ data: {} })
                .mockResolvedValueOnce({
                    data: {
                        data: [
                            {
                                title: "Fallback Album",
                                artist: { name: "Fallback Artist" },
                                cover_big: "https://img/fallback.jpg",
                            },
                        ],
                    },
                });

            const result = await deezerService.getAlbumCover(
                "Fallback Artist",
                "Fallback Album",
            );

            expect(result).toBe("https://img/fallback.jpg");
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        });

        it("normalizes non-Error query failures into Error instances for retry logging", async () => {
            mockAxiosGet.mockRejectedValue("transport down");

            await expect(
                deezerService.getAlbumCover("Broken Artist", "Broken Album"),
            ).resolves.toBeNull();

            expect(mockLoggerError).toHaveBeenCalledWith(
                "Deezer album cover error for Broken Artist - Broken Album:",
                "transport down",
            );
        });
    });

    it("treats redis get failures as cache misses and continues artist lookup", async () => {
        mockRedisGet.mockRejectedValueOnce(new Error("redis read failed"));
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Fallback Artist",
                        picture_xl: "https://img/fallback-artist.jpg",
                    },
                ],
            },
        });

        await expect(
            deezerService.getArtistImage("Fallback Artist"),
        ).resolves.toBe("https://img/fallback-artist.jpg");
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "https://api.deezer.com/search/artist",
            expect.objectContaining({
                params: { q: "Fallback Artist", limit: 1 },
            }),
        );
    });

    it("returns null and logs strict-artist lookup failures", async () => {
        mockAxiosGet.mockRejectedValueOnce(new Error("strict lookup down"));

        await expect(
            deezerService.getArtistImageStrict("Strict Artist"),
        ).resolves.toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Deezer strict artist image error for Strict Artist:",
            "strict lookup down",
        );
    });

    it("logs album-search query failures when every variant request fails", async () => {
        mockAxiosGet.mockRejectedValue(new Error("album search down"));

        await expect(
            deezerService.getAlbumCover("Broken Artist", "Broken Album"),
        ).resolves.toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Deezer album cover error for Broken Artist - Broken Album:",
            "album search down",
        );
    });

    it("returns null when album query construction throws unexpectedly", async () => {
        const querySpy = jest
            .spyOn(deezerService as any, "buildAlbumSearchQueries")
            .mockImplementationOnce(() => {
                throw new Error("query build failed");
            });

        await expect(
            deezerService.getAlbumCover("Explode Artist", "Explode Album"),
        ).resolves.toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Deezer album cover error for Explode Artist - Explode Album:",
            "query build failed",
        );

        querySpy.mockRestore();
    });

    it("falls back to the first track-album hit when no exact artist match exists", async () => {
        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        artist: { name: "Different Artist" },
                        album: { title: "Fallback Album", id: 901 },
                    },
                    {
                        artist: { name: "Another Artist" },
                        album: { title: "Second Album", id: 902 },
                    },
                ],
            },
        });

        await expect(
            deezerService.getTrackAlbum("Target Artist", "Target Track"),
        ).resolves.toEqual({
            albumName: "Fallback Album",
            albumId: "901",
        });
    });

    it("logs redis-get warnings and still fetches cover art from CAA", async () => {
        mockRedisGet.mockRejectedValueOnce(new Error("redis down"));
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                images: [{ front: true, image: "https://img/caa-front.jpg" }],
            },
        });

        await expect(
            coverArtService.getCoverArt("11111111-1111-4111-8111-111111111111"),
        ).resolves.toBe("https://img/caa-front.jpg");
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "Redis get error:",
            expect.any(Error),
        );
    });

    it("handles no-image CAA responses and unknown release-group artists", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                images: [],
            },
        });
        mockMusicBrainzGetReleaseGroup.mockResolvedValueOnce({
            title: "Unknown Artist Album",
            "artist-credit": [{ name: "Unknown Artist" }],
        });
        mockMusicBrainzExtractPrimaryArtist.mockReturnValueOnce(
            "Unknown Artist",
        );

        await expect(
            coverArtService.getCoverArt("22222222-2222-4222-8222-222222222222"),
        ).resolves.toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "caa:22222222-2222-4222-8222-222222222222",
            30 * 24 * 60 * 60,
            "NOT_FOUND",
        );
    });

    it("returns null on a CAA miss without consulting MusicBrainz", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                images: [],
            },
        });

        await expect(
            coverArtService.getCoverArt("33333333-3333-4333-8333-333333333333"),
        ).resolves.toBeNull();
        // The fallback ladder moved to the album-cover resolver; the CAA
        // service no longer resolves release-group context on a miss.
        expect(mockMusicBrainzGetReleaseGroup).not.toHaveBeenCalled();
        expect(mockImageProviderGetAlbumCover).not.toHaveBeenCalled();
    });

    it("clears stale NOT_FOUND cache entries for release groups", async () => {
        mockRedisGet.mockResolvedValueOnce("NOT_FOUND");

        await coverArtService.clearNotFoundCache(
            "  66666666-6666-4666-8666-666666666666  ",
        );

        expect(mockRedisGet).toHaveBeenCalledWith(
            "caa:66666666-6666-4666-8666-666666666666",
        );
        expect(mockRedisDel).toHaveBeenCalledWith(
            "caa:66666666-6666-4666-8666-666666666666",
        );
    });

    it("reads one page of a catalog search", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [{ id: 1 }] } });

        await expect(
            deezerService.searchCatalog("track", "song", {
                limit: 50,
                index: 100,
            }),
        ).resolves.toEqual([{ id: 1 }]);
        expect(mockAxiosGet).toHaveBeenCalledWith(
            "https://api.deezer.com/search/track",
            { params: { q: "song", limit: 50, index: 100 }, timeout: 5000 },
        );
    });

    it("treats a catalog quota reply as a failure", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: { error: { code: 4, message: "Quota limit exceeded" } },
        });

        await expect(
            deezerService.searchCatalog("track", "song", {
                limit: 50,
                index: 0,
            }),
        ).rejects.toThrow("Deezer rate limit reached");
        // The limiter has to see the failure to slow down.
        await expect(
            (rateLimiter.execute as jest.Mock).mock.results[0].value,
        ).rejects.toThrow("rate limit");
    });

    it("treats a catalog reply without a list as a failure", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: {} });
        await expect(
            deezerService.readList(["chart", "0", "tracks"], { limit: 5 }),
        ).rejects.toThrow("Deezer returned no result list");
    });

    it("keeps every part of a list address in its place", async () => {
        mockAxiosGet.mockResolvedValueOnce({ data: { data: [] } });
        await deezerService.readList(["artist", "1/../2?x", "top"], {});
        expect(mockAxiosGet.mock.calls[0][0]).toBe(
            "https://api.deezer.com/artist/1%2F..%2F2%3Fx/top",
        );
        await expect(
            deezerService.readList(["artist", "..", "top"], {}),
        ).rejects.toThrow("Invalid part");
    });
});
