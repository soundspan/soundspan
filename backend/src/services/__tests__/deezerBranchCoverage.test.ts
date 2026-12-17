import axios from "axios";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { deezerService } from "../deezer";

jest.mock("axios");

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
    },
}));

jest.mock("../rateLimiter", () => ({
    rateLimiter: {
        execute: jest.fn(async (_bucket: string, fn: () => Promise<unknown>) =>
            fn(),
        ),
    },
}));

const mockAxiosGet = axios.get as jest.Mock;
const mockRedisGet = redisClient.get as jest.Mock;
const mockRedisSetEx = redisClient.setEx as jest.Mock;
const mockLoggerError = logger.error as jest.Mock;

describe("deezer branch coverage", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRedisGet.mockResolvedValue(null);
        mockRedisSetEx.mockResolvedValue("OK");
    });

    it("parseUrl handles valid url shapes and rejects malformed/unsupported ids", () => {
        expect(
            deezerService.parseUrl("https://www.deezer.com/us/track/123456"),
        ).toEqual({
            type: "track",
            id: "123456",
        });
        expect(
            deezerService.parseUrl("https://www.deezer.com/album/987654?utm=1"),
        ).toEqual({
            type: "album",
            id: "987654",
        });
        expect(
            deezerService.parseUrl("https://www.deezer.com/playlist/321654/"),
        ).toEqual({
            type: "playlist",
            id: "321654",
        });

        expect(
            deezerService.parseUrl("https://www.deezer.com/artist/27"),
        ).toBeNull();
        expect(
            deezerService.parseUrl("https://www.deezer.com/track/not-a-number"),
        ).toBeNull();
        expect(
            deezerService.parseUrl("https://www.deezer.com/album/"),
        ).toBeNull();
    });

    it("maps playlist with missing nested fields and empty tracks", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                id: 444,
                title: null,
                creator: null,
                picture: null,
                tracks: {
                    data: [
                        {
                            id: 1,
                            title: null,
                            artist: null,
                            album: null,
                            duration: null,
                            preview: null,
                        },
                    ],
                },
            },
        });

        await expect(deezerService.getPlaylist("444")).resolves.toEqual({
            id: "444",
            title: "Unknown Playlist",
            description: null,
            creator: "Unknown",
            imageUrl: null,
            trackCount: 1,
            tracks: [
                {
                    deezerId: "1",
                    title: "Unknown",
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

        mockAxiosGet.mockResolvedValueOnce({
            data: { id: 445, tracks: { data: [] } },
        });
        await expect(deezerService.getPlaylist("445")).resolves.toEqual(
            expect.objectContaining({
                id: "445",
                trackCount: 0,
                tracks: [],
            }),
        );
    });

    it("returns null on playlist api error payload or transport failure", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            data: { error: { type: "DataException" } },
        });
        await expect(deezerService.getPlaylist("bad")).resolves.toBeNull();

        mockAxiosGet.mockRejectedValueOnce(new Error("playlist timeout"));
        await expect(deezerService.getPlaylist("boom")).resolves.toBeNull();
        expect(mockLoggerError).toHaveBeenCalledWith(
            "Deezer playlist fetch error:",
            "playlist timeout",
        );
    });

    it("album cover search handles query failures, null payloads, and image fallback fields", async () => {
        mockAxiosGet
            .mockRejectedValueOnce(new Error("429"))
            .mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            title: "Alpha",
                            artist: { name: "Artist" },
                            cover_big: "https://img/alpha-big.jpg",
                        },
                    ],
                },
            });

        await expect(
            deezerService.getAlbumCover("Artist", "Alpha"),
        ).resolves.toBe("https://img/alpha-big.jpg");
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "deezer:album:artist:alpha",
            86400,
            "https://img/alpha-big.jpg",
        );
    });

    it("track album handles cached null, malformed cache, and null album branch", async () => {
        mockRedisGet.mockResolvedValueOnce("null");
        await expect(deezerService.getTrackAlbum("A", "B")).resolves.toBeNull();

        mockRedisGet.mockResolvedValueOnce("{not-json");
        await expect(deezerService.getTrackAlbum("A", "B")).resolves.toBeNull();

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        artist: { name: "Someone" },
                        album: null,
                    },
                ],
            },
        });
        await expect(
            deezerService.getTrackAlbum("Artist", "Song"),
        ).resolves.toBeNull();
        expect(mockRedisSetEx).toHaveBeenCalledWith(
            "deezer:track-album:artist:song",
            86400,
            "null",
        );
    });

    it("uses cache and fallback image/preview fields for artist and track lookups", async () => {
        mockRedisGet.mockResolvedValueOnce("https://cached/artist.jpg");
        await expect(
            deezerService.getArtistImage("Cached Artist"),
        ).resolves.toBe("https://cached/artist.jpg");

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Fallback Artist",
                        picture_xl: null,
                        picture_big: null,
                        picture_medium: "https://img/artist-medium.jpg",
                    },
                ],
            },
        });
        await expect(
            deezerService.getArtistImage("Fallback Artist"),
        ).resolves.toBe("https://img/artist-medium.jpg");

        mockRedisGet.mockResolvedValueOnce("null");
        await expect(
            deezerService.getTrackPreview("A", "B"),
        ).resolves.toBeNull();

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: { data: [{ preview: "https://p/1.mp3" }] },
        });
        await expect(
            deezerService.getTrackPreview("Artist", "Track"),
        ).resolves.toBe("https://p/1.mp3");
    });

    it("handles strict artist cache and exact normalized match selection", async () => {
        mockRedisGet.mockResolvedValueOnce("null");
        await expect(
            deezerService.getArtistImageStrict("Ghost"),
        ).resolves.toBeNull();

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        name: "Ghostface",
                        picture_medium: "https://img/ghostface.jpg",
                    },
                    { name: "GHOST", picture_big: "https://img/ghost-big.jpg" },
                ],
            },
        });
        await expect(deezerService.getArtistImageStrict("ghost")).resolves.toBe(
            "https://img/ghost-big.jpg",
        );
    });

    it("uses cached covers and preview, album, and playlist fallbacks", async () => {
        mockRedisGet.mockResolvedValueOnce("https://cached/cover.jpg");
        await expect(
            deezerService.getAlbumCover("Cached", "Album"),
        ).resolves.toBe("https://cached/cover.jpg");

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: { data: [{ preview: null }] },
        });
        await expect(
            deezerService.getTrackPreview("No", "Preview"),
        ).resolves.toBeNull();

        mockRedisGet.mockResolvedValueOnce(null);
        mockAxiosGet.mockResolvedValueOnce({
            data: {
                data: [
                    {
                        artist: { name: "Exact" },
                        album: { title: "Album Without Id" },
                    },
                ],
            },
        });
        await expect(
            deezerService.getTrackAlbum("Exact", "Song"),
        ).resolves.toEqual({
            albumName: "Album Without Id",
            albumId: "",
        });

        mockAxiosGet.mockResolvedValueOnce({ data: { id: 9 } });
        await expect(deezerService.getPlaylist("9")).resolves.toEqual(
            expect.objectContaining({ tracks: [], trackCount: 0 }),
        );
    });
});
