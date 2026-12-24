import { Request, Response } from "express";

jest.mock("../../services/songSave/songSaveTrigger", () => ({
    saveFinishedPlayIsolated: jest.fn(),
}));
jest.mock("../../services/playbackAvailability", () => ({}));
jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: Request, _res: Response, next: () => void) => next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        track: {
            findUnique: jest.fn(),
            findMany: jest.fn(),
        },
        trackTidal: {
            findUnique: jest.fn(),
            upsert: jest.fn(),
        },
        trackYtMusic: {
            findUnique: jest.fn(),
            upsert: jest.fn(),
        },
        play: {
            create: jest.fn(),
            findMany: jest.fn(),
            count: jest.fn(),
            deleteMany: jest.fn(),
        },
    },
}));

jest.mock("../../services/remoteTrackMetadataResolver", () => ({
    resolveRemoteTrackMetadataForRequest: jest.fn(
        async ({ metadata }: any) => ({
            title: metadata.title ?? "Unknown",
            artist: metadata.artist ?? "Unknown",
            album: metadata.album ?? "Unknown",
            duration: metadata.duration ?? 180,
            thumbnailUrl: metadata.thumbnailUrl,
            isrc: metadata.isrc,
            explicit: metadata.explicit,
            quality: metadata.quality,
        }),
    ),
}));

jest.mock("../../services/scrobbleForwarder", () => ({
    forwardTrackReferenceIsolated: jest.fn(),
    forwardScrobbleIsolated: jest.fn(),
}));

import router from "../plays";
import { prisma } from "../../utils/db";
import { resolveRemoteTrackMetadataForRequest } from "../../services/remoteTrackMetadataResolver";

const mockTrackFindUnique = prisma.track.findUnique as jest.Mock;
const mockTrackFindMany = prisma.track.findMany as jest.Mock;
const mockTrackTidalFindUnique = prisma.trackTidal.findUnique as jest.Mock;
const mockTrackTidalUpsert = prisma.trackTidal.upsert as jest.Mock;
const mockTrackYtMusicFindUnique = prisma.trackYtMusic.findUnique as jest.Mock;
const mockTrackYtMusicUpsert = prisma.trackYtMusic.upsert as jest.Mock;
const mockPlayCreate = prisma.play.create as jest.Mock;
const mockPlayFindMany = prisma.play.findMany as jest.Mock;
const mockPlayCount = prisma.play.count as jest.Mock;
const mockPlayDeleteMany = prisma.play.deleteMany as jest.Mock;
const mockResolveRemoteTrackMetadataForRequest =
    resolveRemoteTrackMetadataForRequest as jest.Mock;

function getGetHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) => entry.route?.path === path && entry.route?.methods?.get,
    );
    if (!layer) throw new Error(`GET route not found: ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function getDeleteHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.delete,
    );
    if (!layer) throw new Error(`DELETE route not found: ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function getPostHandler(path: string) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.post,
    );
    if (!layer) throw new Error(`POST route not found: ${path}`);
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

describe("plays history compatibility", () => {
    const summaryHandler = getGetHandler("/summary");
    const clearHistoryHandler = getDeleteHandler("/history");
    const createPlayHandler = getPostHandler("/");
    const listPlaysHandler = getGetHandler("/");

    beforeEach(() => {
        jest.clearAllMocks();
        mockTrackFindUnique.mockResolvedValue({ id: "track-1" });
        mockTrackFindMany.mockResolvedValue([
            {
                id: "track-1",
                title: "Song",
                album: { title: "Album", artist: { name: "Artist" } },
            },
        ]);
        mockTrackTidalFindUnique.mockResolvedValue(null);
        mockTrackTidalUpsert.mockResolvedValue({ id: "tt-1", tidalId: 123 });
        mockTrackYtMusicFindUnique.mockResolvedValue(null);
        mockTrackYtMusicUpsert.mockResolvedValue({
            id: "yt-1",
            videoId: "abc123",
        });
        mockResolveRemoteTrackMetadataForRequest
            .mockReset()
            .mockImplementation(async ({ metadata }: any) => ({
                title: metadata.title ?? "Unknown",
                artist: metadata.artist ?? "Unknown",
                album: metadata.album ?? "Unknown",
                duration: metadata.duration ?? 180,
                thumbnailUrl: metadata.thumbnailUrl,
                isrc: metadata.isrc,
                explicit: metadata.explicit,
                quality: metadata.quality,
            }));
        mockPlayCreate.mockResolvedValue({
            id: "play-1",
            userId: "user-1",
            trackId: "track-1",
        });
        mockPlayFindMany.mockResolvedValue([]);
    });

    it("returns grouped history counts for summary", async () => {
        mockPlayCount
            .mockResolvedValueOnce(111) // allTime
            .mockResolvedValueOnce(11) // 7d
            .mockResolvedValueOnce(31) // 30d
            .mockResolvedValueOnce(87); // 365d

        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: {},
        } as any;
        const res = createRes();

        await summaryHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            allTime: 111,
            last7Days: 11,
            last30Days: 31,
            last365Days: 87,
        });
        expect(mockPlayCount).toHaveBeenCalledTimes(4);
    });

    it("returns 500 when summary query fails", async () => {
        mockPlayCount.mockRejectedValueOnce(new Error("summary failed"));
        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: {},
        } as any;
        const res = createRes();

        await summaryHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to get play history summary",
        });
    });

    it("clears all history when range=all", async () => {
        mockPlayDeleteMany.mockResolvedValue({ count: 55 });

        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: { range: "all" },
        } as any;
        const res = createRes();

        await clearHistoryHandler(req, res);

        expect(mockPlayDeleteMany).toHaveBeenCalledWith({
            where: { userId: "user-1" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            range: "all",
            deletedCount: 55,
        });
    });

    it("clears bounded history when range=30d", async () => {
        mockPlayDeleteMany.mockResolvedValue({ count: 22 });

        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: { range: "30d" },
        } as any;
        const res = createRes();

        await clearHistoryHandler(req, res);

        expect(mockPlayDeleteMany).toHaveBeenCalledTimes(1);
        expect(mockPlayDeleteMany.mock.calls[0][0].where).toEqual(
            expect.objectContaining({
                userId: "user-1",
                playedAt: expect.objectContaining({
                    gte: expect.any(Date),
                    lte: expect.any(Date),
                }),
            }),
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            range: "30d",
            deletedCount: 22,
        });
    });

    it("returns 400 for invalid range", async () => {
        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: { range: "bad-range" },
        } as any;
        const res = createRes();

        await clearHistoryHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Invalid range. Expected one of: 7d, 30d, 365d, all",
        });
        expect(mockPlayDeleteMany).not.toHaveBeenCalled();
    });

    it("returns 500 when history clear fails", async () => {
        mockPlayDeleteMany.mockRejectedValueOnce(new Error("delete failed"));
        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: { range: "all" },
        } as any;
        const res = createRes();

        await clearHistoryHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to clear play history" });
    });

    it("validates, creates, and fails play-logging requests", async () => {
        const invalidReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: {},
        } as any;
        const invalidRes = createRes();
        await createPlayHandler(invalidReq, invalidRes);
        expect(invalidRes.statusCode).toBe(400);
        expect(invalidRes.body.error).toBe("Invalid request");

        mockTrackFindUnique.mockResolvedValueOnce(null);
        const missingReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: { trackId: "missing-track" },
        } as any;
        const missingRes = createRes();
        await createPlayHandler(missingReq, missingRes);
        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.body).toEqual({
            error: "Track not found",
            code: "PLAY_REFUSED",
        });

        const okReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: { trackId: "track-1" },
        } as any;
        const okRes = createRes();
        await createPlayHandler(okReq, okRes);
        expect(okRes.statusCode).toBe(200);
        expect(mockPlayCreate).toHaveBeenCalledWith({
            data: {
                userId: "user-1",
                trackId: "track-1",
                source: "LIBRARY",
                playedAt: expect.any(Date),
                recordedTrackKey: "library:track-1",
                recordedTitle: "Song",
                recordedArtist: "Artist",
                recordedAlbum: "Album",
            },
        });

        mockTrackFindUnique.mockRejectedValueOnce(new Error("create failed"));
        const errReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: { trackId: "track-1" },
        } as any;
        const errRes = createRes();
        await createPlayHandler(errReq, errRes);
        expect(errRes.statusCode).toBe(500);
        expect(errRes.body).toEqual({ error: "Failed to log play" });
    });

    it("materializes remote tracks when logging tidal or youtube plays", async () => {
        mockPlayCreate
            .mockResolvedValueOnce({
                id: "play-tidal",
                userId: "user-1",
                trackTidalId: "tt-1",
                source: "TIDAL",
                playedAt: expect.any(Date),
            })
            .mockResolvedValueOnce({
                id: "play-yt",
                userId: "user-1",
                trackYtMusicId: "yt-1",
                source: "YOUTUBE_MUSIC",
                playedAt: expect.any(Date),
            });

        const tidalReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: {
                tidalTrackId: 123,
                title: "Remote Tidal",
                artist: "T Artist",
                album: "T Album",
                duration: 222,
            },
        } as any;
        const tidalRes = createRes();
        await createPlayHandler(tidalReq, tidalRes);
        expect(tidalRes.statusCode).toBe(200);
        expect(mockPlayCreate).toHaveBeenCalledWith({
            data: {
                userId: "user-1",
                trackTidalId: "tt-1",
                source: "TIDAL",
                playedAt: expect.any(Date),
                recordedTrackKey: "tidal:123",
                recordedTitle: "Remote Tidal",
                recordedArtist: "T Artist",
                recordedAlbum: "T Album",
            },
        });

        const ytReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: {
                youtubeVideoId: "abc123",
                title: "Remote YT",
                artist: "Y Artist",
                album: "Y Album",
                duration: 201,
                thumbnailUrl: "https://img/abc.jpg",
            },
        } as any;
        const ytRes = createRes();
        await createPlayHandler(ytReq, ytRes);
        expect(ytRes.statusCode).toBe(200);
        expect(mockPlayCreate).toHaveBeenCalledWith({
            data: {
                userId: "user-1",
                trackYtMusicId: "yt-1",
                source: "YOUTUBE_MUSIC",
                playedAt: expect.any(Date),
                recordedTrackKey: "ytmusic:abc123",
                recordedTitle: "Remote YT",
                recordedArtist: "Y Artist",
                recordedAlbum: "Y Album",
            },
        });
    });

    it("repairs placeholder tidal metadata before logging the play", async () => {
        mockTrackTidalUpsert.mockResolvedValueOnce({
            id: "tt-repaired",
            tidalId: 69778330,
        });
        mockPlayCreate.mockResolvedValueOnce({
            id: "play-tidal-repaired",
            userId: "user-1",
            trackTidalId: "tt-repaired",
            source: "TIDAL",
        });
        mockResolveRemoteTrackMetadataForRequest.mockResolvedValueOnce({
            title: "Blinded By The Light",
            artist: "Manfred Mann's Earth Band",
            album: "The Roaring Silence",
            duration: 428,
            isrc: "USWB10800347",
            explicit: false,
        });

        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            body: {
                tidalTrackId: 69778330,
                title: "Unknown",
                artist: "Unknown",
                album: "Unknown",
                duration: 180,
            },
        } as any;
        const res = createRes();
        await createPlayHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(mockResolveRemoteTrackMetadataForRequest).toHaveBeenCalledWith(
            expect.objectContaining({
                provider: "tidal",
                userId: "user-1",
                tidalId: 69778330,
            }),
        );
        expect(mockTrackTidalUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    title: "Blinded By The Light",
                    artist: "Manfred Mann's Earth Band",
                    album: "The Roaring Silence",
                    duration: 428,
                    isrc: "USWB10800347",
                    explicit: false,
                }),
                update: expect.objectContaining({
                    title: "Blinded By The Light",
                    artist: "Manfred Mann's Earth Band",
                    album: "The Roaring Silence",
                    duration: 428,
                    isrc: "USWB10800347",
                    explicit: false,
                }),
            }),
        );
    });

    it("lists recent plays with default/custom limits and handles failures", async () => {
        const defaultReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: {},
        } as any;
        const defaultRes = createRes();
        await listPlaysHandler(defaultReq, defaultRes);
        expect(defaultRes.statusCode).toBe(200);
        expect(mockPlayFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { userId: "user-1" },
                take: 50,
            }),
        );

        const customReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: { limit: "12" },
        } as any;
        const customRes = createRes();
        await listPlaysHandler(customReq, customRes);
        expect(customRes.statusCode).toBe(200);
        expect(mockPlayFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { userId: "user-1" },
                take: 12,
            }),
        );

        mockPlayFindMany.mockRejectedValueOnce(new Error("find failed"));
        const errReq = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: {},
        } as any;
        const errRes = createRes();
        await listPlaysHandler(errReq, errRes);
        expect(errRes.statusCode).toBe(500);
        expect(errRes.body).toEqual({ error: "Failed to get plays" });
    });

    it("keeps removed tracks in history and marks them unplayable", async () => {
        mockPlayFindMany.mockResolvedValueOnce([
            {
                id: "play-removed",
                playedAt: new Date("2026-03-01T10:00:00.000Z"),
                source: "LIBRARY",
                track: {
                    id: "track-removed",
                    title: "Removed Song",
                    duration: 210,
                    trackNo: 1,
                    filePath: "/music/removed.flac",
                    removedAt: new Date("2026-02-01T00:00:00.000Z"),
                    album: {
                        id: "album-1",
                        title: "Album",
                        artist: { id: "artist-1", name: "Artist", mbid: null },
                    },
                },
                trackTidal: null,
                trackYtMusic: null,
            },
        ]);
        const res = createRes();

        await listPlaysHandler(
            {
                user: { id: "user-1" },
                query: {},
            } as any,
            res,
        );

        expect(res.body[0].track.playback).toEqual({
            isPlayable: false,
            reason: "track_removed",
            message:
                "Playback is unavailable because this track was removed from the library.",
        });
    });

    it.each([
        ["99999999", 200],
        ["abc", 50],
        ["25", 25],
    ])("bounds the recent-plays limit %s to %i", async (queryLimit, take) => {
        const req = {
            session: { userId: "user-1" },
            user: { id: "user-1" },
            query: { limit: queryLimit },
        } as any;
        const res = createRes();

        await listPlaysHandler(req, res);

        expect(mockPlayFindMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: { userId: "user-1" },
                take,
            }),
        );
        expect(res.statusCode).toBe(200);
    });
});
