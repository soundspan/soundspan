jest.mock("../../tidalCredentials", () => ({
    readTidalSession: (
        userId: string,
        _ready: unknown,
        load: (
            current: () => boolean,
            retired: AbortSignal,
            listener: string,
        ) => Promise<unknown>,
    ) => load(() => true, new AbortController().signal, userId),
}));
jest.mock("../../youtubeMusicCredentials", () => ({
    readYtPlayback: (
        userId: string,
        _ready: unknown,
        load: (userId: string) => Promise<unknown>,
    ) => load(userId),
}));

const mockTidalStream = jest.fn();
const mockTidalPlaylist = jest.fn();
const mockTidalPublicPlaylist = jest.fn();
const mockYoutubeStream = jest.fn();
const mockYoutubePlaylist = jest.fn();
const mockFindTidal = jest.fn();
const mockFindYoutube = jest.fn();

jest.mock("../../tidalStreaming", () => ({
    tidalStreamingService: {
        getStreamProxy: mockTidalStream,
        getBrowsePlaylist: mockTidalPlaylist,
        getPublicBrowsePlaylist: mockTidalPublicPlaylist,
    },
}));
jest.mock("../../youtubeMusic", () => ({
    ytMusicService: {
        getStreamProxy: mockYoutubeStream,
        getBrowsePlaylist: mockYoutubePlaylist,
    },
}));
jest.mock("../../../utils/db", () => ({
    prisma: {
        trackTidal: { findMany: mockFindTidal },
        trackYtMusic: { findMany: mockFindYoutube },
    },
}));

import { remoteProviderAdapters } from "../adapters";

describe("remote provider adapter table", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it.each([0, 0.5, Number.MAX_SAFE_INTEGER + 1])(
        "rejects an invalid TIDAL mapping %p before dispatch",
        async (tidalTrackId) => {
            await expect(
                remoteProviderAdapters.tidal.streamTrack({
                    userId: "u",
                    quality: "high",
                    tidalTrackId,
                }),
            ).rejects.toThrow("Invalid TIDAL track ID");
            expect(mockTidalStream).not.toHaveBeenCalled();
        },
    );

    it.each([
        "",
        "short",
        "video-123456",
        "video/12345",
        "video?12345",
        "video#12345",
    ])(
        "rejects a malformed YouTube mapping %p before dispatch",
        async (youtubeVideoId) => {
            await expect(
                remoteProviderAdapters.youtube.streamTrack({
                    userId: "u",
                    quality: "high",
                    youtubeVideoId,
                }),
            ).rejects.toThrow("youtubeVideoId");
            expect(mockYoutubeStream).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["shared-tidal-account", "original", "HI_RES_LOSSLESS"],
        ["shared-tidal-account", "medium", "HIGH"],
        ["user-1", "original", "original"],
    ])(
        "streams a mapped song for %s at %s as %s",
        async (listener, quality, tier) => {
            mockTidalStream.mockResolvedValueOnce(null);
            await remoteProviderAdapters.tidal.streamTrack({
                userId: listener,
                tidalTrackId: 42,
                quality,
            });
            expect(mockTidalStream).toHaveBeenCalledWith(
                listener,
                42,
                tier,
                undefined,
                undefined,
            );
        },
    );

    it("routes Tidal operations to Tidal services", async () => {
        const adapter = remoteProviderAdapters.tidal;
        mockTidalStream.mockResolvedValueOnce(null);
        mockTidalPlaylist.mockResolvedValueOnce({ title: "Tidal", tracks: [] });
        mockFindTidal.mockResolvedValueOnce([]);

        await adapter.streamTrack({
            userId: "user-1",
            tidalTrackId: 42,
            quality: "HIGH",
            range: "bytes=0-9",
        });
        await adapter.fetchPlaylist({
            sourceId: "playlist-1",
            userId: "user-1",
            authenticated: true,
            quality: "HIGH",
        });
        await adapter.findTracksByIds(["tidal-row-1"]);

        expect(mockTidalStream).toHaveBeenCalledWith(
            "user-1",
            42,
            "HIGH",
            "bytes=0-9",
            undefined,
        );
        expect(mockTidalPlaylist).toHaveBeenCalledWith(
            "user-1",
            "playlist-1",
            "HIGH",
        );
        expect(mockFindTidal).toHaveBeenCalledWith({
            where: { id: { in: ["tidal-row-1"] } },
        });
    });

    it("routes YouTube operations to YouTube Music services", async () => {
        const adapter = remoteProviderAdapters.youtube;
        mockYoutubeStream.mockResolvedValueOnce(null);
        mockYoutubePlaylist.mockResolvedValueOnce({ title: "YT", tracks: [] });
        mockFindYoutube.mockResolvedValueOnce([]);

        await adapter.streamTrack({
            userId: "oauth-user",
            youtubeVideoId: "video-12345",
            quality: "LOW",
        });
        await adapter.fetchPlaylist({
            sourceId: "playlist-2",
            userId: "oauth-user",
            authenticated: true,
            quality: "HIGH",
        });
        await adapter.findTracksByIds(["yt-row-1"]);

        expect(mockYoutubeStream).toHaveBeenCalledWith(
            "oauth-user",
            "video-12345",
            "low",
            undefined,
            undefined,
        );
        expect(mockYoutubePlaylist).toHaveBeenCalledWith(
            "playlist-2",
            100,
            "oauth-user",
        );
        expect(mockFindYoutube).toHaveBeenCalledWith({
            where: { id: { in: ["yt-row-1"] } },
        });
    });
});
