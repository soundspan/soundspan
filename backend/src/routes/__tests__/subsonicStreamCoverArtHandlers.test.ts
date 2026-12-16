import fs from "fs";
import type { Request, Response } from "express";

const mockGetStreamFilePath = jest.fn();
const mockStreamFileWithRangeSupport = jest.fn();
const mockDestroyStreamingService = jest.fn();
const mockCleanupStreamFile = jest.fn();
const mockLookup = jest.fn();
const mockProxyFederatedTrackStream = jest.fn();
const mockProxyFederatedCover = jest.fn();
const mockLoadPeerPlaybackFallback = jest.fn();
const mockServeMappedProviderStream = jest.fn();
const mockTerminateCommittedStream = jest.fn((res: Response) => {
    if (typeof res.destroy === "function") res.destroy();
    else res.end();
});
const mockGetYtMusicUserIdOrPublic = jest.fn();
const mockSubsonicLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
mockSubsonicLogger.child.mockReturnValue(mockSubsonicLogger);
const mockAudioStreamingService = jest.fn().mockImplementation(() => ({
    getStreamFilePath: mockGetStreamFilePath,
    streamFileWithRangeSupport: mockStreamFileWithRangeSupport,
    destroy: mockDestroyStreamingService,
}));

jest.mock("dns/promises", () => ({
    lookup: (...args: unknown[]) => mockLookup(...args),
}));

jest.mock("../../middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (_req: Request, _res: Response, next: () => void) =>
        next(),
    subsonicRateLimiter: (_req: Request, _res: Response, next: () => void) =>
        next(),
}));

jest.mock("../../utils/subsonicResponse", () => ({
    getResponseFormat: jest.fn(() => "json"),
    sendSubsonicError: jest.fn(),
    sendSubsonicSuccess: jest.fn(),
    SubsonicErrorCode: {
        MISSING_PARAMETER: 10,
        NOT_FOUND: 70,
        GENERIC: 0,
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        track: {
            findFirst: jest.fn(),
        },
        album: {
            findFirst: jest.fn(),
        },
        artist: {
            findFirst: jest.fn(),
        },
        playlist: {
            findFirst: jest.fn(),
        },
    },
}));

jest.mock("../../workers/queues", () => ({
    scanQueue: {
        getActive: jest.fn(),
        getWaiting: jest.fn(),
        getDelayed: jest.fn(),
        add: jest.fn(),
    },
}));

jest.mock("../../services/audioStreaming", () => ({
    AudioStreamingService: mockAudioStreamingService,
}));

jest.mock("../../services/lyrics", () => ({
    getLyrics: jest.fn(),
}));
jest.mock("../../services/federationStreamProxy", () => ({
    proxyFederatedTrackStream: mockProxyFederatedTrackStream,
}));
jest.mock("../../services/federationCoverProxy", () => ({
    proxyFederatedCover: mockProxyFederatedCover,
}));
jest.mock("../../services/peerPlaybackFallback", () => ({
    loadPeerPlaybackFallback: mockLoadPeerPlaybackFallback,
}));
jest.mock("../../services/mappedProviderStream", () => ({
    serveMappedProviderStream: mockServeMappedProviderStream,
    terminateCommittedStream: mockTerminateCommittedStream,
    mappedProviderResponseState: (res: Response) => ({
        headersSent: Boolean(res.headersSent),
        destroyed: Boolean(res.destroyed),
        writableEnded: Boolean(res.writableEnded),
    }),
    isMappedProviderResponseUnusable: (state: {
        headersSent: boolean;
        destroyed: boolean;
        writableEnded: boolean;
    }) => state.headersSent || state.destroyed || state.writableEnded,
}));
jest.mock("../youtubeMusic", () => ({
    getUserIdOrPublic: (...args: unknown[]) =>
        mockGetYtMusicUserIdOrPublic(...args),
}));
jest.mock("../../utils/logger", () => ({ logger: mockSubsonicLogger }));

jest.mock("../../config", () => ({
    config: {
        music: {
            musicPath: "/music",
            transcodeCachePath: "/var/soundspan/transcode",
            transcodeCacheMaxGb: 2,
        },
    },
}));

import { prisma } from "../../utils/db";
import {
    sendSubsonicError,
    sendSubsonicSuccess,
    SubsonicErrorCode,
} from "../../utils/subsonicResponse";
import { AppError, ErrorCategory, ErrorCode } from "../../utils/errors";
import { AudioStreamingService } from "../../services/audioStreaming";
import { handleGetCoverArt, handleStream } from "../subsonic";

function buildReq(query: Record<string, unknown>): Request {
    return {
        query,
        headers: {},
        once: jest.fn(),
        off: jest.fn(),
        user: {
            id: "user-1",
            username: "alice",
            role: "user",
        },
    } as unknown as Request;
}

function buildRes(): Response {
    const res: Partial<Response> = {
        setHeader: jest.fn(),
        status: jest.fn(),
        send: jest.fn(),
        end: jest.fn(),
        headersSent: false,
        writableEnded: false,
        once: jest.fn(),
        off: jest.fn(),
    };
    (res.status as jest.Mock).mockReturnValue(res);
    return res as Response;
}

const mockTrackFindFirst = prisma.track.findFirst as jest.Mock;
const mockAlbumFindFirst = prisma.album.findFirst as jest.Mock;
const mockArtistFindFirst = prisma.artist.findFirst as jest.Mock;
const mockPlaylistFindFirst = prisma.playlist.findFirst as jest.Mock;
const mockSendError = sendSubsonicError as jest.Mock;
const mockSendSuccess = sendSubsonicSuccess as jest.Mock;
const mockAudioServiceConstructor = AudioStreamingService as jest.Mock;

const mockFetch = jest.fn();
let originalFetch: typeof fetch | undefined;

beforeAll(() => {
    originalFetch = global.fetch;
    (global as unknown as { fetch: typeof fetch }).fetch =
        mockFetch as unknown as typeof fetch;
});

afterAll(() => {
    if (originalFetch) {
        global.fetch = originalFetch;
    } else {
        delete (global as unknown as { fetch?: typeof fetch }).fetch;
    }
});

beforeEach(() => {
    jest.clearAllMocks();
    mockGetStreamFilePath.mockReset();
    mockStreamFileWithRangeSupport.mockReset();
    mockDestroyStreamingService.mockReset();
    mockCleanupStreamFile.mockReset();
    mockAudioServiceConstructor.mockClear();
    mockTrackFindFirst.mockReset();
    mockAlbumFindFirst.mockReset();
    mockArtistFindFirst.mockReset();
    mockPlaylistFindFirst.mockReset();
    mockFetch.mockReset();
    mockLookup.mockReset();
    mockLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockProxyFederatedTrackStream.mockResolvedValue(undefined);
    mockProxyFederatedCover.mockResolvedValue(true);
    mockLoadPeerPlaybackFallback.mockResolvedValue([]);
    mockServeMappedProviderStream.mockResolvedValue({ status: "served" });
    mockGetYtMusicUserIdOrPublic.mockResolvedValue("user-1");
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe("handleStream", () => {
    it("passes a positive integer timeOffset to an uncached transcode tier", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "track-1",
            origin: "LOCAL",
            remoteId: null,
            mime: "audio/flac",
            filePath: "Artist/Track.flac",
            fileModified: new Date("2024-02-02T00:00:00Z"),
            federationPeer: null,
        });
        jest.spyOn(fs, "existsSync").mockReturnValue(true);
        mockGetStreamFilePath.mockResolvedValue({
            filePath: "/tmp/offset-track.mp3",
            mimeType: "audio/mpeg",
            cleanup: mockCleanupStreamFile,
        });
        mockStreamFileWithRangeSupport.mockResolvedValue(undefined);

        const req = buildReq({
            id: "tr-track-1",
            maxBitRate: "128",
            timeOffset: "42",
        });
        const res = buildRes();

        await handleStream(req, res);

        expect(mockGetStreamFilePath).toHaveBeenCalledWith(
            "track-1",
            "low",
            expect.any(Date),
            expect.stringContaining("/music"),
            42,
            expect.any(AbortSignal),
        );
        expect(mockStreamFileWithRangeSupport).toHaveBeenCalledWith(
            req,
            res,
            "/tmp/offset-track.mp3",
            "audio/mpeg",
        );
        expect(mockCleanupStreamFile).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["request abort", "request", "aborted"],
        ["response close", "response", "close"],
        ["response failure", "response", "error"],
    ])("cancels an offset transcode on %s", async (_label, target, event) => {
        mockTrackFindFirst.mockResolvedValue({
            id: "track-1",
            origin: "LOCAL",
            remoteId: null,
            mime: "audio/flac",
            filePath: "Artist/Track.flac",
            fileModified: new Date("2024-02-02T00:00:00Z"),
            federationPeer: null,
        });
        jest.spyOn(fs, "existsSync").mockReturnValue(true);
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        let transcodeSignal: AbortSignal | undefined;
        mockGetStreamFilePath.mockImplementation(
            (...args: unknown[]) =>
                new Promise((_resolve, reject) => {
                    transcodeSignal = args[5] as AbortSignal;
                    transcodeSignal.addEventListener(
                        "abort",
                        () => reject(new Error("cancelled")),
                        { once: true },
                    );
                    markStarted();
                }),
        );
        const req = buildReq({
            id: "tr-track-1",
            maxBitRate: "128",
            timeOffset: "42",
        });
        const res = buildRes();

        const handling = handleStream(req, res);
        await started;
        const emitter = target === "request" ? req : res;
        const listener = (emitter.once as jest.Mock).mock.calls.find(
            ([registeredEvent]) => registeredEvent === event,
        )?.[1] as (() => void) | undefined;
        expect(listener).toBeDefined();

        listener?.();
        await handling;

        expect(transcodeSignal?.aborted).toBe(true);
        expect(mockDestroyStreamingService).toHaveBeenCalledTimes(1);
    });

    it("ignores timeOffset when original quality is selected", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "track-1",
            origin: "LOCAL",
            remoteId: null,
            mime: "audio/flac",
            filePath: "Artist/Track.flac",
            fileModified: new Date("2024-02-02T00:00:00Z"),
            federationPeer: null,
        });
        jest.spyOn(fs, "existsSync").mockReturnValue(true);
        mockGetStreamFilePath.mockResolvedValue({
            filePath: "/music/Artist/Track.flac",
            mimeType: "audio/flac",
        });
        mockStreamFileWithRangeSupport.mockResolvedValue(undefined);

        await handleStream(
            buildReq({ id: "tr-track-1", timeOffset: "42" }),
            buildRes(),
        );

        expect(mockGetStreamFilePath).toHaveBeenCalledWith(
            "track-1",
            "original",
            expect.any(Date),
            expect.stringContaining("/music"),
        );
    });

    it.each(["-1", "1.5", "invalid"])(
        "normalizes invalid timeOffset %s to zero",
        async (timeOffset) => {
            mockTrackFindFirst.mockResolvedValue({
                id: "track-1",
                origin: "LOCAL",
                remoteId: null,
                mime: "audio/flac",
                filePath: "Artist/Track.flac",
                fileModified: new Date("2024-02-02T00:00:00Z"),
                federationPeer: null,
            });
            jest.spyOn(fs, "existsSync").mockReturnValue(true);
            mockGetStreamFilePath.mockResolvedValue({
                filePath: "/var/soundspan/transcode/track.mp3",
                mimeType: "audio/mpeg",
            });
            mockStreamFileWithRangeSupport.mockResolvedValue(undefined);

            await handleStream(
                buildReq({
                    id: "tr-track-1",
                    maxBitRate: "128",
                    timeOffset,
                }),
                buildRes(),
            );

            expect(mockGetStreamFilePath).toHaveBeenCalledWith(
                "track-1",
                "low",
                expect.any(Date),
                expect.stringContaining("/music"),
            );
        },
    );

    it("proxies a federated Range request to its active peer", async () => {
        const track = {
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: {
                id: "peer-1",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
                outboundStatus: "ACTIVE",
            },
        };
        mockTrackFindFirst.mockResolvedValue(track);
        const req = buildReq({ id: "tr-federated-track" });
        req.headers.range = "bytes=10-20";
        const res = buildRes();

        await handleStream(req, res);

        expect(mockProxyFederatedTrackStream).toHaveBeenCalledWith({
            req,
            res,
            peer: track.federationPeer,
            remoteId: "remote-track",
            trackId: "federated-track",
            sourceModified: track.fileModified,
            sourceMime: "audio/flac",
            quality: "original",
        });
        expect(mockAudioServiceConstructor).not.toHaveBeenCalled();
    });

    it("logs a normalized warning when an active federated proxy fails", async () => {
        const failure = new Error("transient peer failure");
        mockTrackFindFirst.mockResolvedValue({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: {
                id: "peer-1",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
                outboundStatus: "ACTIVE",
            },
        });
        mockProxyFederatedTrackStream.mockRejectedValueOnce(failure);

        await handleStream(buildReq({ id: "tr-federated-track" }), buildRes());

        expect(mockSubsonicLogger.warn).toHaveBeenCalledWith(
            "Federated stream proxy failed",
            { error: failure },
        );
        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.GENERIC,
            "Federation peer is offline",
            "json",
            undefined,
        );
    });

    it("ends a failed federated stream after headers without writing an error body", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: {
                id: "peer-1",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
                outboundStatus: "ACTIVE",
            },
        });
        mockProxyFederatedTrackStream.mockRejectedValueOnce(
            new Error("mid-stream failure"),
        );
        const res = buildRes();
        (res as Response & { headersSent: boolean }).headersSent = true;

        await handleStream(buildReq({ id: "tr-federated-track" }), res);

        expect(res.end).toHaveBeenCalledTimes(1);
        expect(mockSendError).not.toHaveBeenCalled();
        expect(mockSubsonicLogger.warn).toHaveBeenCalledTimes(1);
    });

    it("maps an offline federated peer to a Subsonic generic error", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: {
                id: "peer-1",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
                outboundStatus: "OFFLINE",
            },
        });

        await handleStream(buildReq({ id: "tr-federated-track" }), buildRes());

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.GENERIC,
            "Federation peer is offline",
            "json",
            undefined,
        );
        expect(mockProxyFederatedTrackStream).not.toHaveBeenCalled();
    });

    it("streams the local dedup twin when a Subsonic peer is offline", async () => {
        mockTrackFindFirst
            .mockResolvedValueOnce({
                id: "federated-track",
                origin: "FEDERATED",
                remoteId: "remote-track",
                mime: "audio/flac",
                filePath: null,
                fileModified: new Date("2026-08-15T12:00:00Z"),
                federationPeer: {
                    id: "peer-1",
                    baseUrl: "https://peer.example",
                    outboundToken: "v2:encrypted-token",
                    outboundStatus: "OFFLINE",
                },
            })
            .mockResolvedValueOnce({
                id: "local-track",
                origin: "LOCAL",
                remoteId: null,
                mime: "audio/flac",
                filePath: "Artist/Album/track.flac",
                fileModified: new Date("2026-08-15T12:00:00Z"),
                federationPeer: null,
            });
        mockLoadPeerPlaybackFallback.mockResolvedValueOnce([
            { source: "library", trackId: "local-track" },
        ]);
        const existsSpy = jest
            .spyOn(fs, "existsSync")
            .mockReturnValueOnce(true);
        mockGetStreamFilePath.mockResolvedValueOnce({
            filePath: "/music/Artist/Album/track.flac",
            mimeType: "audio/flac",
        });

        await handleStream(buildReq({ id: "tr-federated-track" }), buildRes());

        expect(mockLoadPeerPlaybackFallback).toHaveBeenCalledWith(
            "federated-track",
        );
        expect(mockStreamFileWithRangeSupport).toHaveBeenCalled();
        expect(mockSendError).not.toHaveBeenCalled();
        existsSpy.mockRestore();
    });

    it("serves an existing provider mapping for an offline Subsonic peer", async () => {
        mockTrackFindFirst.mockResolvedValueOnce({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: {
                id: "peer-1",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
                outboundStatus: "OFFLINE",
            },
        });
        mockLoadPeerPlaybackFallback.mockResolvedValueOnce([
            { source: "ytmusic", youtubeVideoId: "video-1" },
        ]);
        const req = buildReq({ id: "tr-federated-track" });
        const res = buildRes();

        await handleStream(req, res);

        expect(mockServeMappedProviderStream).toHaveBeenCalledWith({
            req,
            res,
            userId: "user-1",
            quality: "original",
            fallback: { source: "ytmusic", youtubeVideoId: "video-1" },
        });
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("advances from a pre-header TIDAL failure to YouTube", async () => {
        mockTrackFindFirst.mockResolvedValueOnce({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: {
                id: "peer-1",
                baseUrl: "https://peer.example",
                outboundToken: "v2:encrypted-token",
                outboundStatus: "OFFLINE",
            },
        });
        mockLoadPeerPlaybackFallback.mockResolvedValueOnce([
            { source: "tidal", tidalTrackId: 42 },
            { source: "ytmusic", youtubeVideoId: "video-1" },
        ]);
        mockServeMappedProviderStream
            .mockResolvedValueOnce({
                status: "failed",
                error: new Error("TIDAL unavailable"),
                responseState: {
                    headersSent: false,
                    destroyed: false,
                    writableEnded: false,
                },
            })
            .mockResolvedValueOnce({ status: "served" });

        await handleStream(buildReq({ id: "tr-federated-track" }), buildRes());

        expect(mockGetYtMusicUserIdOrPublic).not.toHaveBeenCalled();
        expect(mockServeMappedProviderStream).toHaveBeenCalledTimes(2);
        expect(mockServeMappedProviderStream).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                userId: "user-1",
                quality: "original",
                fallback: {
                    source: "ytmusic",
                    youtubeVideoId: "video-1",
                },
            }),
        );
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("returns PEER_OFFLINE after all mapped provider rungs fail", async () => {
        mockTrackFindFirst.mockResolvedValueOnce({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: null,
        });
        mockLoadPeerPlaybackFallback.mockResolvedValueOnce([
            { source: "tidal", tidalTrackId: 42 },
            { source: "ytmusic", youtubeVideoId: "video-1" },
        ]);
        mockServeMappedProviderStream.mockResolvedValue({
            status: "failed",
            error: new Error("provider unavailable"),
            responseState: {
                headersSent: false,
                destroyed: false,
                writableEnded: false,
            },
        });

        await handleStream(buildReq({ id: "tr-federated-track" }), buildRes());

        expect(mockServeMappedProviderStream).toHaveBeenCalledTimes(2);
        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.GENERIC,
            "Federation peer is offline",
            "json",
            undefined,
        );
    });

    it("destroys a committed mapped stream without advancing or writing an error", async () => {
        mockTrackFindFirst.mockResolvedValueOnce({
            id: "federated-track",
            origin: "FEDERATED",
            remoteId: "remote-track",
            mime: "audio/flac",
            filePath: null,
            fileModified: new Date("2026-08-15T12:00:00Z"),
            federationPeer: null,
        });
        mockLoadPeerPlaybackFallback.mockResolvedValueOnce([
            { source: "tidal", tidalTrackId: 42 },
            { source: "ytmusic", youtubeVideoId: "video-1" },
        ]);
        const res = buildRes();
        const destroy = jest.fn();
        (res as Response & { destroy: jest.Mock }).destroy = destroy;
        (res as Response & { headersSent: boolean }).headersSent = true;
        mockServeMappedProviderStream.mockResolvedValueOnce({
            status: "failed",
            error: new Error("stream reset"),
            responseState: {
                headersSent: true,
                destroyed: false,
                writableEnded: false,
            },
        });

        await expect(
            handleStream(buildReq({ id: "tr-federated-track" }), res),
        ).resolves.toBeUndefined();

        expect(mockServeMappedProviderStream).toHaveBeenCalledTimes(1);
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        "stops after a destroyed mapped body with headersSent=%s",
        async (headersSent) => {
            mockTrackFindFirst.mockResolvedValueOnce({
                id: "federated-track",
                origin: "FEDERATED",
                remoteId: "remote-track",
                mime: "audio/flac",
                filePath: null,
                fileModified: new Date("2026-08-15T12:00:00Z"),
                federationPeer: null,
            });
            mockLoadPeerPlaybackFallback.mockResolvedValueOnce([
                { source: "tidal", tidalTrackId: 42 },
                { source: "ytmusic", youtubeVideoId: "video-1" },
            ]);
            mockServeMappedProviderStream.mockResolvedValueOnce({
                status: "failed",
                responseState: {
                    headersSent,
                    writableEnded: false,
                    destroyed: true,
                },
                error: new Error("body failed"),
            });
            const res = buildRes();

            await expect(
                handleStream(
                    buildReq({ id: "tr-federated-track", maxBitRate: "128" }),
                    res,
                ),
            ).resolves.toBeUndefined();

            expect(mockServeMappedProviderStream).toHaveBeenCalledTimes(1);
            expect(mockSendError).not.toHaveBeenCalled();
            expect(res.end).not.toHaveBeenCalled();
        },
    );

    it("returns not found instead of streaming a removed library track", async () => {
        mockTrackFindFirst.mockImplementationOnce(
            async ({ where }: { where: { removedAt?: null } }) =>
                where.removedAt === null
                    ? null
                    : {
                          id: "removed-track",
                          filePath: "Artist/Removed.flac",
                          fileModified: new Date("2024-01-01T00:00:00Z"),
                      },
        );

        await handleStream(buildReq({ id: "tr-removed-track" }), buildRes());

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Song not found",
            "json",
            undefined,
        );
        expect(mockAudioServiceConstructor).not.toHaveBeenCalled();
    });

    it("returns not found for malformed stream ids", async () => {
        const res = buildRes();

        await handleStream(
            buildReq({
                id: "bad-id",
            }),
            res,
        );

        expect(mockTrackFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "bad-id",
                    removedAt: null,
                    AND: expect.any(Array),
                    album: {
                        location: { in: ["LIBRARY", "FEDERATED"] },
                    },
                }),
            }),
        );
        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Song not found",
            "json",
            undefined,
        );
    });

    it("returns not found when the resolved file path is missing", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "track-1",
            filePath: "Artist/Track.flac",
            fileModified: new Date("2024-01-01T00:00:00Z"),
        });
        const existsSpy = jest.spyOn(fs, "existsSync").mockReturnValue(false);

        await handleStream(
            buildReq({
                id: "tr-track-1",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "File not found",
            "json",
            undefined,
        );
        expect(mockAudioServiceConstructor).not.toHaveBeenCalled();
        existsSpy.mockRestore();
    });

    it("falls back to original quality when FFmpeg is not available", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "track-1",
            filePath: "Artist/Track.flac",
            fileModified: new Date("2024-02-02T00:00:00Z"),
        });
        jest.spyOn(fs, "existsSync").mockReturnValue(true);
        mockGetStreamFilePath
            .mockRejectedValueOnce(
                new AppError(
                    ErrorCode.FFMPEG_NOT_FOUND,
                    ErrorCategory.FATAL,
                    "FFmpeg not available",
                ),
            )
            .mockResolvedValueOnce({
                filePath: "/music/Artist/Track.flac",
                mimeType: "audio/flac",
            });
        mockStreamFileWithRangeSupport.mockResolvedValue(undefined);

        const req = buildReq({
            id: "tr-track-1",
            maxBitRate: "128",
        });
        const res = buildRes();

        await handleStream(req, res);

        expect(mockGetStreamFilePath).toHaveBeenNthCalledWith(
            1,
            "track-1",
            "low",
            expect.any(Date),
            expect.stringContaining("/music"),
        );
        expect(mockGetStreamFilePath).toHaveBeenNthCalledWith(
            2,
            "track-1",
            "original",
            expect.any(Date),
            expect.stringContaining("/music"),
        );
        expect(mockStreamFileWithRangeSupport).toHaveBeenCalledWith(
            req,
            res,
            "/music/Artist/Track.flac",
            "audio/flac",
        );
        expect(mockDestroyStreamingService).toHaveBeenCalled();
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("returns missing-parameter when stream id is omitted", async () => {
        await handleStream(buildReq({}), buildRes());

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.MISSING_PARAMETER,
            "Required parameter 'id' is missing",
            "json",
            undefined,
        );
    });

    it("returns generic error when stream quality resolution fails", async () => {
        mockTrackFindFirst.mockResolvedValue({
            id: "track-1",
            filePath: "Artist/Track.flac",
            fileModified: new Date("2024-03-03T00:00:00Z"),
        });
        jest.spyOn(fs, "existsSync").mockReturnValue(true);
        mockGetStreamFilePath.mockRejectedValue(new Error("transcode failure"));

        const req = buildReq({
            id: "tr-track-1",
            maxBitRate: "192",
        });
        const res = buildRes();

        await handleStream(req, res);

        expect(mockAudioServiceConstructor).toHaveBeenCalledTimes(1);
        expect(mockGetStreamFilePath).toHaveBeenCalledTimes(1);
        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.GENERIC,
            "Failed to stream",
            "json",
            undefined,
        );
        expect(mockDestroyStreamingService).toHaveBeenCalled();
        expect(mockStreamFileWithRangeSupport).not.toHaveBeenCalled();
    });

    it("returns generic error when stream lookup fails", async () => {
        mockTrackFindFirst.mockRejectedValue(new Error("db down"));

        await handleStream(
            buildReq({
                id: "tr-track-1",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.GENERIC,
            "Failed to stream",
            "json",
            undefined,
        );
        expect(mockStreamFileWithRangeSupport).not.toHaveBeenCalled();
    });
});

describe("handleGetCoverArt", () => {
    it("falls back to the owning peer for a federated album cover", async () => {
        const peer = {
            id: "peer-1",
            baseUrl: "https://peer.example",
            outboundToken: "v2:encrypted-token",
            outboundStatus: "ACTIVE",
        };
        mockAlbumFindFirst
            .mockResolvedValueOnce({ coverUrl: null })
            .mockResolvedValueOnce({
                remoteId: "remote-album",
                federationPeer: peer,
            });
        const req = buildReq({ id: "al-federated-album" });
        const res = buildRes();

        await handleGetCoverArt(req, res);

        expect(mockProxyFederatedCover).toHaveBeenCalledWith({
            req,
            res,
            peer,
            remoteId: "remote-album",
        });
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("returns early with subsonic error when cover id is missing", async () => {
        await handleGetCoverArt(buildReq({}), buildRes());

        expect(mockSendError).toHaveBeenCalled();
    });

    it("serves native cover art files and sets image headers", async () => {
        const nativeCoverPath = "/var/soundspan/covers/album/cover.png";
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "native:album/cover.png",
        });
        jest.spyOn(fs, "existsSync").mockImplementation(
            (inputPath: fs.PathLike) => inputPath === nativeCoverPath,
        );
        jest.spyOn(fs, "readFileSync").mockReturnValue(
            Buffer.from("fake", "utf-8"),
        );

        const res = buildRes();

        await handleGetCoverArt(
            buildReq({
                id: "al-album-1",
            }),
            res,
        );

        expect(mockSendError).not.toHaveBeenCalled();
        expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "image/png");
        expect(res.setHeader).toHaveBeenCalledWith(
            "Cache-Control",
            "public, max-age=86400",
        );
        expect(res.setHeader).toHaveBeenCalledWith("Accept-Ranges", "bytes");
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.send).toHaveBeenCalledWith(expect.any(Buffer));
    });

    it("serves native webp cover art with webp content type", async () => {
        const nativeCoverPath = "/var/soundspan/covers/album/cover.webp";
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "native:album/cover.webp",
        });
        jest.spyOn(fs, "existsSync").mockImplementation(
            (inputPath: fs.PathLike) => inputPath === nativeCoverPath,
        );
        jest.spyOn(fs, "readFileSync").mockReturnValue(
            Buffer.from("fake-webp", "utf-8"),
        );

        const res = buildRes();

        await handleGetCoverArt(
            buildReq({
                id: "al-album-webp",
            }),
            res,
        );

        expect(res.setHeader).toHaveBeenCalledWith(
            "Content-Type",
            "image/webp",
        );
        expect(res.status).toHaveBeenCalledWith(200);
    });

    it("returns not found when no cover art can be resolved", async () => {
        mockAlbumFindFirst.mockResolvedValue(null);

        await handleGetCoverArt(
            buildReq({
                id: "al-album-no-cover",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
    });

    it("returns not found when remote cover art responds with 404", async () => {
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "https://cdn.soundspan.test/covers/album.jpg",
        });
        mockFetch.mockResolvedValue({
            ok: false,
            status: 404,
            arrayBuffer: jest.fn(),
            headers: {
                get: jest.fn().mockReturnValue("image/jpeg"),
            },
        });

        await handleGetCoverArt(
            buildReq({
                id: "al-album-2",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
    });

    it("rejects a cover host that resolves to a private address without fetching it", async () => {
        const coverUrl = "https://covers.attacker.test/metadata.jpg";
        mockAlbumFindFirst.mockResolvedValue({ coverUrl });
        mockLookup.mockResolvedValue([
            { address: "169.254.169.254", family: 4 },
        ]);

        await handleGetCoverArt(
            buildReq({ id: "al-private-dns-cover" }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
        expect(mockFetch).not.toHaveBeenCalledWith(coverUrl, expect.anything());
    });

    it("does not follow a public cover redirect to a private address", async () => {
        const coverUrl = "https://covers.example.test/redirect.jpg";
        const privateUrl = "http://169.254.169.254/latest";
        mockAlbumFindFirst.mockResolvedValue({ coverUrl });
        mockFetch.mockResolvedValueOnce(
            new Response(null, {
                status: 302,
                headers: { location: privateUrl },
            }),
        );

        await handleGetCoverArt(
            buildReq({ id: "al-private-redirect-cover" }),
            buildRes(),
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch).not.toHaveBeenCalledWith(
            privateUrl,
            expect.anything(),
        );
        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
    });

    it("serves a public-resolving remote cover with its content type", async () => {
        const coverUrl = "https://covers.example.test/public.png";
        mockAlbumFindFirst.mockResolvedValue({ coverUrl });
        mockFetch.mockResolvedValueOnce(
            new Response("public-cover-bytes", {
                status: 200,
                headers: { "content-type": "image/png" },
            }),
        );
        const res = buildRes();

        await handleGetCoverArt(buildReq({ id: "al-public-cover" }), res);

        expect(mockLookup).toHaveBeenCalledWith("covers.example.test", {
            all: true,
        });
        expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "image/png");
        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("serves artist cover art through artist lookup", async () => {
        mockArtistFindFirst.mockResolvedValue({
            heroUrl: "https://cdn.soundspan.test/covers/artist.jpg",
        });
        mockFetch.mockResolvedValue({
            ok: true,
            status: 200,
            arrayBuffer: jest
                .fn()
                .mockResolvedValue(Buffer.from("artist-cover")),
            headers: {
                get: jest.fn().mockReturnValue("image/jpeg"),
            },
        });
        const res = buildRes();

        await handleGetCoverArt(
            buildReq({
                id: "ar-artist-1",
            }),
            res,
        );

        expect(mockArtistFindFirst).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("serves cover art for track entities using the track album cover", async () => {
        mockTrackFindFirst.mockResolvedValue({
            album: {
                coverUrl: "https://cdn.soundspan.test/covers/track-album.jpg",
            },
        });
        mockFetch.mockResolvedValue({
            ok: true,
            status: 200,
            arrayBuffer: jest
                .fn()
                .mockResolvedValue(Buffer.from("track-cover")),
            headers: {
                get: jest.fn().mockReturnValue("image/jpeg"),
            },
        });
        const res = buildRes();

        await handleGetCoverArt(
            buildReq({
                id: "tr-track-1",
            }),
            res,
        );

        expect(mockTrackFindFirst).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("serves playlist cover art from the first playlist item with a cover", async () => {
        mockPlaylistFindFirst.mockResolvedValue({
            items: [
                {
                    track: {
                        album: {
                            coverUrl: null,
                        },
                    },
                },
                {
                    track: {
                        album: {
                            coverUrl:
                                "https://cdn.soundspan.test/covers/playlist.jpg",
                        },
                    },
                },
            ],
        });
        mockFetch.mockResolvedValue({
            ok: true,
            status: 200,
            arrayBuffer: jest
                .fn()
                .mockResolvedValue(Buffer.from("playlist-cover")),
            headers: {
                get: jest.fn().mockReturnValue("image/jpeg"),
            },
        });
        const res = buildRes();

        await handleGetCoverArt(
            buildReq({
                id: "pl-playlist-1",
            }),
            res,
        );

        expect(mockPlaylistFindFirst).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("falls back to generic entity lookup when id parsing fails", async () => {
        mockAlbumFindFirst.mockResolvedValue(null);
        mockArtistFindFirst.mockResolvedValue({
            heroUrl: "https://cdn.soundspan.test/covers/fallback-artist.jpg",
        });
        mockTrackFindFirst.mockResolvedValue(null);
        mockPlaylistFindFirst.mockResolvedValue(null);
        mockFetch.mockResolvedValue({
            ok: true,
            status: 200,
            arrayBuffer: jest
                .fn()
                .mockResolvedValue(Buffer.from("fallback-cover")),
            headers: {
                get: jest.fn().mockReturnValue("image/jpeg"),
            },
        });
        const res = buildRes();

        await handleGetCoverArt(
            buildReq({
                id: " loose-entity-id ",
            }),
            res,
        );

        expect(mockAlbumFindFirst).toHaveBeenCalled();
        expect(mockArtistFindFirst).toHaveBeenCalled();
        expect(mockTrackFindFirst).toHaveBeenCalled();
        expect(mockPlaylistFindFirst).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
    });

    it("returns not found when native cover path does not exist", async () => {
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "native:album/missing.png",
        });
        jest.spyOn(fs, "existsSync").mockReturnValue(false);

        await handleGetCoverArt(
            buildReq({
                id: "al-album-missing",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
    });

    it("falls back to the owning peer when a federated native cover is missing", async () => {
        mockAlbumFindFirst
            .mockResolvedValueOnce({
                coverUrl: "native:album/missing-federated.png",
            })
            .mockResolvedValueOnce({
                remoteId: "remote-album-1",
                federationPeer: {
                    id: "peer-1",
                    baseUrl: "https://peer.example",
                    outboundToken: "encrypted-token",
                    outboundStatus: "ACTIVE",
                },
            });
        jest.spyOn(fs, "existsSync").mockReturnValue(false);
        const req = buildReq({ id: "al-federated-missing-native" });
        const res = buildRes();

        await handleGetCoverArt(req, res);

        expect(mockProxyFederatedCover).toHaveBeenCalledWith({
            req,
            res,
            peer: expect.objectContaining({ id: "peer-1" }),
            remoteId: "remote-album-1",
        });
        expect(mockSendError).not.toHaveBeenCalled();
    });

    it("returns not found when cover url is not public", async () => {
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "file:///etc/passwd",
        });

        await handleGetCoverArt(
            buildReq({
                id: "al-album-private",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each([
        "http://169.254.169.254/x",
        "http://127.0.0.2/x",
        "http://[fe80::1]/x",
    ])(
        "rejects blocked literal cover URL %s without fetching",
        async (coverUrl) => {
            mockAlbumFindFirst.mockResolvedValue({ coverUrl });

            await handleGetCoverArt(
                buildReq({ id: "al-blocked-literal-cover" }),
                buildRes(),
            );

            expect(mockSendError).toHaveBeenCalledWith(
                expect.anything(),
                SubsonicErrorCode.NOT_FOUND,
                "Cover art not found",
                "json",
                undefined,
            );
            expect(mockFetch).not.toHaveBeenCalled();
        },
    );

    it("returns generic error when remote cover art fetch fails with non-404", async () => {
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "https://cdn.soundspan.test/covers/error.jpg",
        });
        mockFetch.mockResolvedValue({
            ok: false,
            status: 500,
            arrayBuffer: jest.fn(),
            headers: {
                get: jest.fn().mockReturnValue("image/jpeg"),
            },
        });

        await handleGetCoverArt(
            buildReq({
                id: "al-album-error",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.GENERIC,
            "Failed to fetch cover art",
            "json",
            undefined,
        );
    });

    it("returns not found when native cover URL escapes configured cover root", async () => {
        mockAlbumFindFirst.mockResolvedValue({
            coverUrl: "native:../../outside/cover.png",
        });

        await handleGetCoverArt(
            buildReq({
                id: "al-album-escape",
            }),
            buildRes(),
        );

        expect(mockSendError).toHaveBeenCalledWith(
            expect.anything(),
            SubsonicErrorCode.NOT_FOUND,
            "Cover art not found",
            "json",
            undefined,
        );
    });
});
