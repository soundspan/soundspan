import { Request, Response } from "express";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";

jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (_req: Request, _res: Response, next: () => void) =>
        next(),
    requireAdmin: jest.requireActual("../../middleware/auth").requireAdmin,
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

jest.mock("../../config", () => ({
    config: {
        music: {
            musicPath: "/music",
        },
    },
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../../services/lidarr", () => ({
    lidarrService: {
        isEnabled: jest.fn(),
        addArtist: jest.fn(),
        searchAlbum: jest.fn(),
        getAlbumReleases: jest.fn(),
        grabRelease: jest.fn(),
    },
}));

jest.mock("../../services/soulseek", () => ({
    soulseekService: {
        isAvailable: jest.fn(),
    },
}));

jest.mock("../../services/tidal", () => ({
    tidalService: {
        isAvailable: jest.fn(),
    },
}));

const mockQueueAdminTidalSong = jest.fn();
jest.mock("../../services/songDownload/adminSongDownload", () => ({
    queueAdminTidalSong: (...args: unknown[]) =>
        mockQueueAdminTidalSong(...args),
}));

jest.mock("../../services/youtubeDownload", () => ({
    youtubeDownloadService: {
        isAvailable: jest.fn(),
        getAlbumDownloadJobStatus: jest.fn(),
        cancelAlbumDownload: jest.fn(),
    },
}));

const mockEnqueueAlbumDownloadInBackground = jest.fn();
const mockEnqueueArtistDownloadExpansionInBackground = jest.fn();
jest.mock("../../services/albumDownloadQueueService", () => ({
    enqueueAlbumDownloadInBackground: (...args: unknown[]) =>
        mockEnqueueAlbumDownloadInBackground(...args),
    enqueueArtistDownloadExpansionInBackground: (...args: unknown[]) =>
        mockEnqueueArtistDownloadExpansionInBackground(...args),
}));

jest.mock("../../services/musicbrainz", () => ({
    musicBrainzService: {
        getArtist: jest.fn(),
        getReleaseGroups: jest.fn(),
        getReleaseGroup: jest.fn(),
    },
}));

jest.mock("../../services/lastfm", () => ({
    lastFmService: {
        getArtistCorrection: jest.fn(),
    },
}));
jest.mock("../../services/musicData/artistNames", () => {
    const { lastFmService } = jest.requireMock("../../services/lastfm");
    return { getArtistCorrection: lastFmService.getArtistCorrection };
});

jest.mock("../../services/simpleDownloadManager", () => ({
    simpleDownloadManager: {
        clearLidarrQueue: jest.fn(),
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        musicRequest: { findFirst: jest.fn(), groupBy: jest.fn() },
        downloadJob: {
            updateMany: jest.fn(),
            updateManyAndReturn: jest.fn(),
            findMany: jest.fn(),
            findFirst: jest.fn(),
            update: jest.fn(),
            deleteMany: jest.fn(),
            create: jest.fn(),
        },
        unavailableAlbum: {
            findMany: jest.fn(),
            findFirst: jest.fn(),
            delete: jest.fn(),
        },
        discoveryTrack: {
            update: jest.fn(),
        },
        album: {
            findFirst: jest.fn(),
        },
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
    },
}));

import router from "../downloads";
import { prisma } from "../../utils/db";
import { getSystemSettings } from "../../utils/systemSettings";
import { lidarrService } from "../../services/lidarr";
import { soulseekService } from "../../services/soulseek";
import { tidalService } from "../../services/tidal";
import { youtubeDownloadService } from "../../services/youtubeDownload";
import { musicBrainzService } from "../../services/musicbrainz";
import { lastFmService } from "../../services/lastfm";
import { simpleDownloadManager } from "../../services/simpleDownloadManager";
import { logger } from "../../utils/logger";

const mockGetSystemSettings = getSystemSettings as jest.Mock;

const mockLidarrIsEnabled = lidarrService.isEnabled as jest.Mock;
const mockLidarrAddArtist = lidarrService.addArtist as jest.Mock;
const mockLidarrSearchAlbum = lidarrService.searchAlbum as jest.Mock;
const mockLidarrGrabRelease = lidarrService.grabRelease as jest.Mock;

const mockSoulseekAvailable = soulseekService.isAvailable as jest.Mock;
const mockTidalAvailable = tidalService.isAvailable as jest.Mock;
const mockYoutubeAvailable = youtubeDownloadService.isAvailable as jest.Mock;

const mockGetArtist = musicBrainzService.getArtist as jest.Mock;
const mockGetReleaseGroups = musicBrainzService.getReleaseGroups as jest.Mock;
const mockGetArtistCorrection = lastFmService.getArtistCorrection as jest.Mock;

const mockClearLidarrQueue =
    simpleDownloadManager.clearLidarrQueue as jest.Mock;
const mockLogger = logger as jest.Mocked<typeof logger>;

const mockDownloadFindMany = prisma.downloadJob.findMany as jest.Mock;
const mockDownloadFindFirst = prisma.downloadJob.findFirst as jest.Mock;
const mockDownloadUpdateMany = prisma.downloadJob.updateMany as jest.Mock;
const mockPatch = prisma.downloadJob.updateManyAndReturn as jest.Mock;
const mockApproved = prisma.musicRequest.findFirst as jest.Mock;
const mockApprovedGroups = prisma.musicRequest.groupBy as jest.Mock;
const queued = {
    id: "job-1",
    userId: "user-1",
    status: "pending",
    type: "album",
    startedAt: null,
    updatedAt: new Date(),
    lidarrRef: null,
    lidarrAlbumId: null,
    correlationId: null,
    discoveryBatchId: null,
    metadata: { queuedVia: "album-download-queue" },
};
const mockDownloadUpdate = prisma.downloadJob.update as jest.Mock;
const mockDownloadDeleteMany = prisma.downloadJob.deleteMany as jest.Mock;
const mockDownloadCreate = prisma.downloadJob.create as jest.Mock;

const mockUnavailableFindMany = prisma.unavailableAlbum.findMany as jest.Mock;
const mockUnavailableFindFirst = prisma.unavailableAlbum.findFirst as jest.Mock;
const mockUnavailableDelete = prisma.unavailableAlbum.delete as jest.Mock;

const mockDiscoveryUpdate = prisma.discoveryTrack.update as jest.Mock;
const mockAlbumFindFirst = prisma.album.findFirst as jest.Mock;
const mockTransaction = prisma.$transaction as jest.Mock;

function getRouteHandler(
    path: string,
    method: "get" | "post" | "delete" | "patch",
    stackIndex = 0,
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );

    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    }

    return layer.route.stack[stackIndex].handle;
}

function getFinalRouteHandler(
    path: string,
    method: "get" | "post" | "delete" | "patch",
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );

    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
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

async function flushAsyncWork() {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
}

describe("downloads routes runtime", () => {
    const availabilityHandler = getRouteHandler("/availability", "get");
    const createJobAdmin = getRouteHandler("/", "post");
    const createJobHandler = getFinalRouteHandler("/", "post");
    const tidalTrackAdmin = getRouteHandler("/tidal-track", "post");
    const tidalTrackHandler = getFinalRouteHandler("/tidal-track", "post");
    const clearAllHandler = getRouteHandler("/clear-all", "delete");
    const clearLidarrQueueAdmin = getRouteHandler(
        "/clear-lidarr-queue",
        "post",
    );
    const clearLidarrQueueHandler = getRouteHandler(
        "/clear-lidarr-queue",
        "post",
        1,
    );
    const failedListHandler = getRouteHandler("/failed", "get");
    const failedDismissHandler = getRouteHandler("/failed/:id", "delete");
    const releasesAdmin = getRouteHandler("/releases/:albumMbid", "get");
    const grabAdmin = getRouteHandler("/grab", "post");
    const grabHandler = getFinalRouteHandler("/grab", "post");
    const getJobHandler = getRouteHandler("/:id", "get");
    const patchJobHandler = getRouteHandler("/:id", "patch");
    const deleteJobHandler = getRouteHandler("/:id", "delete");
    const listJobsHandler = getRouteHandler("/", "get");
    const keepTrackAdmin = getRouteHandler("/keep-track", "post");
    const keepTrackHandler = getFinalRouteHandler("/keep-track", "post");

    beforeEach(() => {
        jest.clearAllMocks();
        mockTransaction.mockReset();

        mockGetSystemSettings.mockResolvedValue({
            musicPath: "/music",
            downloadSource: "soulseek",
            primaryFailureFallback: "none",
        });

        mockLidarrIsEnabled.mockResolvedValue(true);
        mockLidarrAddArtist.mockResolvedValue({ id: 101 });
        mockLidarrSearchAlbum.mockResolvedValue([]);
        mockLidarrGrabRelease.mockResolvedValue(true);

        mockSoulseekAvailable.mockResolvedValue(true);
        mockTidalAvailable.mockResolvedValue(false);
        mockQueueAdminTidalSong.mockResolvedValue("queued");
        mockYoutubeAvailable.mockResolvedValue(false);
        mockEnqueueAlbumDownloadInBackground.mockReturnValue(undefined);
        mockEnqueueArtistDownloadExpansionInBackground.mockReturnValue(
            undefined,
        );

        mockGetArtist.mockResolvedValue(null);
        mockGetReleaseGroups.mockResolvedValue([]);
        mockGetArtistCorrection.mockResolvedValue(null);

        mockDownloadFindMany.mockResolvedValue([]);
        mockDownloadFindFirst.mockReset().mockResolvedValue(null);
        mockDownloadUpdate.mockResolvedValue({});
        mockDownloadDeleteMany.mockResolvedValue({ count: 0 });
        mockDownloadUpdateMany.mockReset().mockResolvedValue({ count: 1 });
        mockApproved.mockReset().mockResolvedValue(null);
        mockApprovedGroups.mockReset().mockResolvedValue([]);
        mockPatch.mockReset().mockResolvedValue([]);
        mockDownloadCreate.mockResolvedValue({
            id: "job-1",
            status: "pending",
        });

        mockUnavailableFindMany.mockResolvedValue([]);
        mockUnavailableFindFirst.mockResolvedValue(null);
        mockUnavailableDelete.mockResolvedValue({ id: "failed-1" });

        mockDiscoveryUpdate.mockResolvedValue({});

        mockAlbumFindFirst.mockResolvedValue(null);

        mockClearLidarrQueue.mockResolvedValue({ removed: 2, errors: [] });

        mockTransaction.mockImplementation(async (callback: any) =>
            callback({
                ...prisma,
                $queryRaw: jest.fn().mockResolvedValue([]),
                downloadJob: {
                    ...prisma.downloadJob,
                    create: jest.fn().mockResolvedValue({
                        id: "job-1",
                        status: "pending",
                    }),
                },
            }),
        );
    });

    it("returns service availability flags", async () => {
        mockLidarrIsEnabled.mockResolvedValue(false);
        mockSoulseekAvailable.mockResolvedValue(true);
        mockTidalAvailable.mockResolvedValue(false);
        mockYoutubeAvailable.mockResolvedValue(true);

        const req = {} as any;
        const res = createRes();

        await availabilityHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            enabled: true,
            lidarr: false,
            soulseek: true,
            tidal: false,
            youtube: true,
        });
    });

    it("returns 500 when availability checks fail", async () => {
        mockLidarrIsEnabled.mockRejectedValueOnce(new Error("lidarr down"));

        const req = {} as any;
        const res = createRes();

        await availabilityHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to check download availability",
        });
    });

    it.each(["queued", "already-queued"])(
        "accepts an available TIDAL track with %s status",
        async (status) => {
            mockTidalAvailable.mockResolvedValueOnce(true);
            mockQueueAdminTidalSong.mockResolvedValueOnce(status);
            const req = {
                body: { tidalTrackId: 12345 },
                user: { id: "admin-1", role: "admin" },
            } as any;
            const res = createRes();

            await tidalTrackHandler(req, res);

            expect(res.statusCode).toBe(202);
            expect(res.body).toEqual({ tidalTrackId: 12345, status });
            expect(mockQueueAdminTidalSong).toHaveBeenCalledWith(
                "admin-1",
                12345,
            );
            expect(mockTidalAvailable.mock.invocationCallOrder[0]).toBeLessThan(
                mockQueueAdminTidalSong.mock.invocationCallOrder[0],
            );
        },
    );

    it.each([
        ["missing", {}, "Invalid input: expected number, received undefined"],
        [
            "string",
            { tidalTrackId: "123" },
            "Invalid input: expected number, received string",
        ],
        ["negative", { tidalTrackId: -1 }, "tidalTrackId must be positive"],
        [
            "non-integer",
            { tidalTrackId: 1.5 },
            "tidalTrackId must be an integer",
        ],
        [
            "too large",
            { tidalTrackId: 2147483648 },
            "tidalTrackId must be at most 2147483647",
        ],
    ])("returns 400 for a %s TIDAL track id", async (_case, body, error) => {
        const req = {
            body,
            user: { id: "admin-1", role: "admin" },
        } as any;
        const res = createRes();

        await tidalTrackHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error });
        expect(mockTidalAvailable).not.toHaveBeenCalled();
        expect(mockQueueAdminTidalSong).not.toHaveBeenCalled();
    });

    it("rejects a non-admin before queuing a TIDAL track", async () => {
        const req = {
            user: { id: "user-1", role: "user" },
            body: { tidalTrackId: 12345 },
        } as any;
        const res = createRes();
        const next = jest.fn();

        await tidalTrackAdmin(req, res, next);

        expect(res.statusCode).toBe(403);
        expect(res.body).toEqual({ error: "Admin access required" });
        expect(next).not.toHaveBeenCalled();
        expect(mockTidalAvailable).not.toHaveBeenCalled();
        expect(mockQueueAdminTidalSong).not.toHaveBeenCalled();
    });

    it("returns 503 before enqueue when TIDAL is unavailable", async () => {
        mockTidalAvailable.mockResolvedValueOnce(false);
        const req = {
            body: { tidalTrackId: 12345 },
            user: { id: "admin-1", role: "admin" },
        } as any;
        const res = createRes();

        await tidalTrackHandler(req, res);

        expect(res.statusCode).toBe(503);
        expect(res.body).toEqual({
            error: "TIDAL downloads are not available",
        });
        expect(mockQueueAdminTidalSong).not.toHaveBeenCalled();
    });

    it("uses the canonical 500 response for unexpected TIDAL queue errors", async () => {
        mockTidalAvailable.mockRejectedValueOnce(new Error("probe failed"));
        const req = {
            body: { tidalTrackId: 12345 },
            user: { id: "admin-1", role: "admin" },
        } as any;
        const res = createRes();

        await tidalTrackHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to queue TIDAL track download",
        });
        expect(mockQueueAdminTidalSong).not.toHaveBeenCalled();
    });

    it.each([
        [
            "ordinary session",
            "creating a download job",
            createJobAdmin,
            {
                session: { userId: "user-1" },
                user: { id: "user-1", role: "user" },
                body: {},
            },
        ],
        [
            "ordinary API key",
            "creating a download job",
            createJobAdmin,
            {
                headers: { "x-api-key": "ordinary-user-key" },
                user: { id: "user-1", role: "user" },
                body: {},
            },
        ],
        [
            "ordinary session",
            "mutating Lidarr during release lookup",
            releasesAdmin,
            {
                session: { userId: "user-1" },
                user: { id: "user-1", role: "user" },
                params: { albumMbid: "rg-1" },
                query: {},
            },
        ],
        [
            "ordinary API key",
            "mutating Lidarr during release lookup",
            releasesAdmin,
            {
                headers: { "x-api-key": "ordinary-user-key" },
                user: { id: "user-1", role: "user" },
                params: { albumMbid: "rg-1" },
                query: {},
            },
        ],
        [
            "ordinary session",
            "grabbing a release",
            grabAdmin,
            {
                session: { userId: "user-1" },
                user: { id: "user-1", role: "user" },
                body: {},
            },
        ],
        [
            "ordinary API key",
            "grabbing a release",
            grabAdmin,
            {
                headers: { "x-api-key": "ordinary-user-key" },
                user: { id: "user-1", role: "user" },
                body: {},
            },
        ],
        [
            "ordinary session",
            "keeping a discovery track",
            keepTrackAdmin,
            {
                session: { userId: "user-1" },
                user: { id: "user-1", role: "user" },
                body: { discoveryTrackId: "disc-track-1" },
            },
        ],
        [
            "ordinary API key",
            "keeping a discovery track",
            keepTrackAdmin,
            {
                headers: { "x-api-key": "ordinary-user-key" },
                user: { id: "user-1", role: "user" },
                body: { discoveryTrackId: "disc-track-1" },
            },
        ],
    ])(
        "rejects an %s before %s",
        async (_credentialType, _operation, adminMiddleware, request) => {
            const res = createRes();
            const next = jest.fn();

            await adminMiddleware(request as any, res, next);

            expect(res.statusCode).toBe(403);
            expect(res.body).toEqual({ error: "Admin access required" });
            expect(next).not.toHaveBeenCalled();
            expect(mockGetSystemSettings).not.toHaveBeenCalled();
            expect(mockLidarrIsEnabled).not.toHaveBeenCalled();
            expect(mockLidarrSearchAlbum).not.toHaveBeenCalled();
            expect(mockLidarrGrabRelease).not.toHaveBeenCalled();
            expect(mockTransaction).not.toHaveBeenCalled();
            expect(mockDownloadCreate).not.toHaveBeenCalled();
        },
    );

    it("returns 400 for missing create-job required fields", async () => {
        const req = {
            body: { type: "album", mbid: "rg-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Missing required fields: type, mbid, subject",
        });
    });

    it("returns 400 for invalid create-job type", async () => {
        const req = {
            body: { type: "track", mbid: "rg-1", subject: "Artist - Album" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "Type must be 'artist' or 'album'" });
    });

    it("returns 400 for invalid create-job downloadType", async () => {
        const req = {
            body: {
                type: "album",
                mbid: "rg-1",
                subject: "Artist - Album",
                downloadType: "invalid",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "downloadType must be 'library' or 'discovery'",
        });
    });

    it("returns 400 when no download service is configured", async () => {
        mockLidarrIsEnabled.mockResolvedValue(false);
        mockSoulseekAvailable.mockResolvedValue(false);
        mockTidalAvailable.mockResolvedValue(false);
        mockYoutubeAvailable.mockResolvedValue(false);

        const req = {
            body: { type: "album", mbid: "rg-1", subject: "Artist - Album" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "No download service configured. Please set up Lidarr, Soulseek, TIDAL, or YouTube Music.",
        });
    });

    it("returns duplicate details when album job already exists in transaction", async () => {
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                $queryRaw: jest.fn().mockResolvedValue([
                    {
                        id: "existing-job",
                        status: "processing",
                        subject: "Artist - Album",
                        createdAt: new Date(),
                    },
                ]),
                downloadJob: {
                    create: jest.fn(),
                },
            }),
        );

        const req = {
            body: {
                type: "album",
                mbid: "rg-1",
                subject: "Artist - Album",
                artistName: "Artist",
                albumTitle: "Album",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "existing-job",
                duplicate: true,
                message: "Download already in progress",
            }),
        );
    });

    it("creates an album job and wires it to the dispatcher", async () => {
        mockGetArtistCorrection.mockResolvedValueOnce({
            corrected: true,
            canonicalName: "Correct Artist",
        });

        const createdJob = { id: "job-created", status: "pending" };

        const createAlbumJob = jest.fn().mockResolvedValue(createdJob);
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                $queryRaw: jest.fn().mockResolvedValue([]),
                downloadJob: {
                    create: createAlbumJob,
                },
            }),
        );

        const req = {
            body: {
                type: "album",
                mbid: "rg-1",
                subject: "Typo Artist - Album",
                artistName: "Typo Artist",
                artistMbid: "artist-mbid-1",
                albumTitle: "Album",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);
        await new Promise((resolve) => setImmediate(resolve));

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                id: "job-created",
                status: "pending",
                message: "Download job created. Processing in background.",
            }),
        );
        expect(mockEnqueueAlbumDownloadInBackground).toHaveBeenCalledWith({
            jobId: "job-created",
            type: "album",
            mbid: "rg-1",
            subject: "Typo Artist - Album",
            artistName: "Correct Artist",
            artistMbid: "artist-mbid-1",
            albumTitle: "Album",
        });
        expect(createAlbumJob).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    metadata: expect.objectContaining({
                        queuedVia: "album-download-queue",
                        artistMbid: "artist-mbid-1",
                    }),
                }),
            }),
        );
    });

    it("returns existing active job for P2002 race-condition collisions", async () => {
        mockTransaction.mockRejectedValueOnce({ code: "P2002" });
        mockDownloadFindFirst.mockResolvedValueOnce({
            id: "race-job",
            status: "pending",
        });

        const req = {
            body: {
                type: "album",
                mbid: "rg-race",
                subject: "Artist - Album",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            id: "race-job",
            status: "pending",
            duplicate: true,
            message: "Download already in progress",
        });
    });

    it("queues artist expansion without calling Lidarr or MusicBrainz", async () => {
        const createArtistJob = jest.fn().mockResolvedValue({
            id: "artist-job-1",
            status: "pending",
        });
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                $queryRaw: jest.fn().mockResolvedValue([]),
                downloadJob: { create: createArtistJob },
            }),
        );

        const req = {
            body: {
                type: "artist",
                mbid: "artist-mbid-1",
                subject: "Alias Artist",
                downloadType: "discovery",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(mockLidarrAddArtist).not.toHaveBeenCalled();
        expect(mockGetArtist).not.toHaveBeenCalled();
        expect(mockGetReleaseGroups).not.toHaveBeenCalled();
        expect(createArtistJob).toHaveBeenCalledWith({
            data: {
                userId: "user-1",
                type: "artist",
                targetMbid: "artist-mbid-1",
                subject: "Alias Artist",
                status: "pending",
                metadata: {
                    queuedVia: "artist-download-expansion",
                    downloadType: "discovery",
                    rootFolderPath: "/music/discovery",
                    artistName: "Alias Artist",
                    batchId: expect.any(String),
                    statusText: "Queued",
                },
            },
        });
        expect(
            mockEnqueueArtistDownloadExpansionInBackground,
        ).toHaveBeenCalledWith({
            jobId: "artist-job-1",
            artistMbid: "artist-mbid-1",
            artistName: "Alias Artist",
            downloadType: "discovery",
            rootFolderPath: "/music/discovery",
            userId: "user-1",
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            id: "artist-job-1",
            status: "pending",
            downloadType: "discovery",
            rootFolderPath: "/music/discovery",
            message: "Enumerating discography in the background",
        });
    });

    it("returns an active duplicate instead of queueing artist expansion", async () => {
        const createArtistJob = jest.fn();
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                $queryRaw: jest.fn().mockResolvedValue([
                    {
                        id: "artist-job-existing",
                        status: "processing",
                        subject: "Artist Name",
                        targetMbid: "artist-mbid-2",
                        type: "artist",
                    },
                ]),
                downloadJob: { create: createArtistJob },
            }),
        );

        const req = {
            body: {
                type: "artist",
                mbid: "artist-mbid-2",
                subject: "Artist Name",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);

        expect(createArtistJob).not.toHaveBeenCalled();
        expect(
            mockEnqueueArtistDownloadExpansionInBackground,
        ).not.toHaveBeenCalled();
        expect(mockLidarrAddArtist).not.toHaveBeenCalled();
        expect(mockGetReleaseGroups).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            id: "artist-job-existing",
            status: "processing",
            downloadType: "library",
            rootFolderPath: "/music",
            message: "Download already in progress",
            duplicate: true,
        });
    });

    it("clears jobs for the current user with optional status filter", async () => {
        mockDownloadUpdateMany.mockResolvedValueOnce({ count: 3 });

        const req = {
            user: { id: "user-1" },
            query: { status: "failed" },
        } as any;
        const res = createRes();

        await clearAllHandler(req, res);

        expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
        expect(mockDownloadUpdateMany).toHaveBeenCalledWith({
            where: { userId: "user-1", status: "failed", cleared: false },
            data: { cleared: true },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, deleted: 3 });
    });

    it("returns 500 on user-scoped routes when auth context is missing", async () => {
        const req = { query: {} } as any;
        const res = createRes();

        await clearAllHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to clear downloads" });
    });

    it("rejects non-admin users before clearing Lidarr queue entries", async () => {
        const req = { user: { id: "user-1", role: "user" } } as any;
        const res = createRes();
        const next = jest.fn();

        await clearLidarrQueueAdmin(req, res, next);

        expect(res.statusCode).toBe(403);
        expect(res.body).toEqual({ error: "Admin access required" });
        expect(next).not.toHaveBeenCalled();
        expect(mockClearLidarrQueue).not.toHaveBeenCalled();
    });

    it("allows admins to clear Lidarr queue entries", async () => {
        mockClearLidarrQueue.mockResolvedValueOnce({
            removed: 4,
            errors: ["raw lidarr failure detail"],
        });

        const req = { user: { id: "admin-1", role: "admin" } } as any;
        const res = createRes();
        const next = jest.fn();

        await clearLidarrQueueAdmin(req, res, next);
        expect(next).toHaveBeenCalledTimes(1);
        await clearLidarrQueueHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, removed: 4, errors: 1 });
        expect(JSON.stringify(res.body)).not.toContain(
            "raw lidarr failure detail",
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
            "Clear Lidarr queue completed with errors",
            {
                errorCount: 1,
                errors: ["raw lidarr failure detail"],
            },
        );
    });

    it("returns 500 when clearing Lidarr queue fails", async () => {
        mockClearLidarrQueue.mockRejectedValueOnce(
            new Error("lidarr queue timeout"),
        );

        const req = { user: { id: "admin-1", role: "admin" } } as any;
        const res = createRes();

        await clearLidarrQueueHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to clear Lidarr queue" });
    });

    it("lists failed albums for the current user", async () => {
        mockUnavailableFindMany.mockResolvedValueOnce([
            { id: "failed-1", userId: "user-1" },
        ]);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await failedListHandler(req, res);

        expect(mockUnavailableFindMany).toHaveBeenCalledWith({
            where: { userId: "user-1" },
            orderBy: { createdAt: "desc" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual([{ id: "failed-1", userId: "user-1" }]);
    });

    it("returns 404 when dismissing a failed album not owned by user", async () => {
        mockUnavailableFindFirst.mockResolvedValueOnce(null);

        const req = {
            params: { id: "failed-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await failedDismissHandler(req, res);

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Failed album not found" });
    });

    it("dismisses an owned failed album", async () => {
        mockUnavailableFindFirst.mockResolvedValueOnce({
            id: "failed-1",
            userId: "user-1",
        });

        const req = {
            params: { id: "failed-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await failedDismissHandler(req, res);

        expect(mockUnavailableDelete).toHaveBeenCalledWith({
            where: { id: "failed-1" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true });
    });

    it("validates required fields for interactive grab", async () => {
        const req = {
            body: {
                lidarrAlbumId: 10,
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await grabHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({
            error: "Missing required fields: guid, lidarrAlbumId",
        });
    });

    it("returns 400 for grab when Lidarr is not configured", async () => {
        mockLidarrIsEnabled.mockResolvedValueOnce(false);

        const req = {
            body: {
                guid: "guid-1",
                lidarrAlbumId: 55,
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await grabHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "Lidarr not configured" });
    });

    it("returns duplicate grab payload when an active job already exists", async () => {
        mockDownloadFindFirst.mockResolvedValueOnce({
            id: "existing-job",
            status: "processing",
        });

        const req = {
            body: {
                guid: "guid-1",
                lidarrAlbumId: "42",
                albumMbid: " rg-42 ",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await grabHandler(req, res);

        expect(mockDownloadFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: [{ lidarrAlbumId: 42 }, { targetMbid: "rg-42" }],
                }),
            }),
        );
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            duplicate: true,
            jobId: "existing-job",
            message: "Download already in progress for this album",
        });
    });

    it("marks grab job failed when Lidarr grab call fails", async () => {
        mockDownloadCreate.mockResolvedValueOnce({ id: "grab-job-1" });
        mockLidarrGrabRelease.mockResolvedValueOnce(false);

        const req = {
            body: {
                guid: "guid-1",
                indexerId: 12,
                lidarrAlbumId: 55,
                albumMbid: "rg-55",
                artistName: "Artist",
                albumTitle: "Album",
                title: "Release 1",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await grabHandler(req, res);

        expect(mockDownloadUpdate).toHaveBeenCalledWith({
            where: { id: "grab-job-1" },
            data: expect.objectContaining({
                status: "failed",
                error: "Failed to grab release from indexer",
            }),
        });
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to grab release" });
    });

    it("returns success payload when grab is accepted", async () => {
        mockDownloadCreate.mockResolvedValueOnce({ id: "grab-job-2" });
        mockLidarrGrabRelease.mockResolvedValueOnce(true);

        const req = {
            body: {
                guid: "guid-2",
                indexerId: 9,
                lidarrAlbumId: 77,
                albumMbid: "rg-77",
                artistName: "Artist",
                albumTitle: "Album",
                title: "Release 2",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await grabHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            jobId: "grab-job-2",
            message: 'Downloading "Album" - release grabbed from indexer',
        });
    });

    it("returns 404 for unknown download job lookup", async () => {
        mockDownloadFindFirst.mockResolvedValueOnce(null);

        const req = {
            params: { id: "missing-job" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await getJobHandler(req, res);

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Download job not found" });
    });

    it("returns a download job when lookup succeeds", async () => {
        mockDownloadFindFirst.mockResolvedValueOnce({
            id: "job-lookup",
            status: "processing",
            userId: "user-1",
        });

        const req = {
            params: { id: "job-lookup" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await getJobHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            id: "job-lookup",
            status: "processing",
            userId: "user-1",
        });
    });

    function cancellationRequest(role = "user") {
        return { user: { id: "user-1", role }, params: { id: "job-1" } };
    }

    it.each([" job-1", "job-1 ", "job-1\n", "j".repeat(257)])(
        "rejects a malformed ID before either write",
        async (id) => {
            const req = {
                ...cancellationRequest(),
                params: { id },
                body: { status: "completed" },
            };
            const cancel = createRes();
            const finish = createRes();
            await deleteJobHandler(req, cancel);
            await patchJobHandler(req, finish);
            expect([cancel.statusCode, finish.statusCode]).toEqual([400, 400]);
            expect(mockDownloadFindFirst).not.toHaveBeenCalled();
        },
    );

    it("only clears terminal history", async () => {
        const req = { ...cancellationRequest(), query: {} };
        const res = createRes();
        await clearAllHandler(req, res);
        expect(mockDownloadUpdateMany).toHaveBeenCalledWith({
            where: {
                userId: "user-1",
                cleared: false,
                status: { in: ["completed", "failed", "exhausted"] },
            },
            data: { cleared: true },
        });
        expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
        expect(mockClearLidarrQueue).not.toHaveBeenCalled();
    });

    it.each(["pending", "processing", ["failed", "completed"]])(
        "rejects an invalid history status %p",
        async (status) => {
            const res = createRes();
            await clearAllHandler(
                { ...cancellationRequest(), query: { status } },
                res,
            );
            expect(res.statusCode).toBe(400);
            expect(mockDownloadUpdateMany).not.toHaveBeenCalled();
            expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
        },
    );

    it("patches only the owner's unfinished manual row", async () => {
        mockDownloadFindFirst.mockResolvedValueOnce({
            ...queued,
            metadata: null,
        });
        mockPatch.mockResolvedValueOnce([{ id: "job-1", status: "completed" }]);
        const res = createRes();
        await patchJobHandler(
            { ...cancellationRequest(), body: { status: "completed" } },
            res,
        );
        expect(mockPatch).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "job-1",
                userId: "user-1",
                status: "pending",
                startedAt: null,
            }),
            data: { status: "completed", completedAt: expect.any(Date) },
        });
        expect(res.body).toEqual({ id: "job-1", status: "completed" });
    });

    it.each(["cancelled", "pending", "processing", "forged"])(
        "prevents a patch to %s",
        async (status) => {
            const res = createRes();
            mockDownloadFindFirst.mockResolvedValueOnce(queued);
            await patchJobHandler(
                { ...cancellationRequest(), body: { status } },
                res,
            );
            expect(res.statusCode).toBe(400);
            expect(mockDownloadUpdate).not.toHaveBeenCalled();
            expect(mockPatch).not.toHaveBeenCalled();
        },
    );

    it.each([
        queued,
        { ...queued, status: "cancelled" },
        { ...queued, status: "processing", lidarrRef: "remote" },
    ])("blocks manual completion of a managed or terminal row", async (job) => {
        mockDownloadFindFirst.mockResolvedValueOnce(job);
        const res = createRes();
        await patchJobHandler(
            { ...cancellationRequest(), body: { status: "completed" } },
            res,
        );
        expect(res.statusCode).toBe(409);
        expect(mockPatch).not.toHaveBeenCalled();
        expect(mockDownloadUpdate).not.toHaveBeenCalled();
    });

    it("cancels once and replays the same result without deleting a job", async () => {
        mockTransaction.mockImplementation((operation) => operation(prisma));
        mockDownloadFindFirst
            .mockResolvedValueOnce(queued)
            .mockResolvedValueOnce({ ...queued, status: "cancelled" });
        for (let i = 0; i < 2; i++) {
            const res = createRes();
            await deleteJobHandler(cancellationRequest(), res);
            expect(res.statusCode).toBe(200);
            expect(res.body).toEqual({
                success: true,
                deleted: false,
                status: "cancelled",
            });
        }
        expect(mockDownloadUpdateMany).toHaveBeenCalledTimes(1);
        expect(mockDownloadUpdateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "job-1",
                status: "pending",
                startedAt: null,
                userId: "user-1",
            }),
            data: expect.objectContaining({
                status: "cancelled",
                completedAt: expect.any(Date),
            }),
        });
        expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
    });

    it.each(["pending", "retry"])(
        "returns a truthful %s result for an album stop",
        async (expected) => {
            const job = {
                ...queued,
                status: "processing",
                startedAt: new Date(),
                metadata: {
                    ...queued.metadata,
                    currentSource: "youtube",
                    youtubeAlbumJobId: "729aa82df65d45e9b163bcbae7b81a31",
                    youtubeAlbumBrowseId: "MPRE123",
                },
            };
            mockTransaction.mockImplementation((operation) =>
                operation(prisma),
            );
            mockDownloadFindFirst.mockImplementation(({ where }) =>
                typeof where.id === "string" ? job : null,
            );
            mockDownloadUpdateMany.mockImplementation(({ data }) => {
                Object.assign(job, data);
                return { count: 1 };
            });
            const status = {
                status: "downloading",
                jobId: job.metadata.youtubeAlbumJobId,
                browseId: job.metadata.youtubeAlbumBrowseId,
            };
            const get =
                youtubeDownloadService.getAlbumDownloadJobStatus as jest.Mock;
            get.mockResolvedValueOnce(status);
            const stop =
                youtubeDownloadService.cancelAlbumDownload as jest.Mock;
            if (expected === "pending") stop.mockResolvedValueOnce(status);
            else
                stop.mockRejectedValueOnce(
                    new Error("private provider response"),
                );
            const res = createRes();
            await deleteJobHandler(cancellationRequest(), res);
            expect(res.statusCode).toBe(expected === "pending" ? 202 : 503);
            if (expected === "pending")
                expect(res.body).toEqual({
                    success: true,
                    deleted: false,
                    status: "pending",
                });
            else expect(res.body).toMatchObject({ code: "retry" });
            expect(JSON.stringify(res.body)).not.toContain(
                "private provider response",
            );
            expect(stop).toHaveBeenCalledTimes(1);
            expect(job.status).toBe("processing");
            expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
        },
    );

    it("does not disclose a missing or foreign job", async () => {
        mockTransaction.mockImplementation((operation) => operation(prisma));
        const res = createRes();
        await deleteJobHandler(cancellationRequest(), res);
        expect(res.statusCode).toBe(404);
        expect(mockDownloadFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "job-1", userId: "user-1" },
            }),
        );
        expect(mockDownloadUpdateMany).not.toHaveBeenCalled();
    });

    it.each(["user", "admin"])(
        "leaves inferred Lidarr transfers alone for %s",
        async (role) => {
            mockTransaction.mockImplementation((operation) =>
                operation(prisma),
            );
            mockDownloadFindFirst.mockResolvedValueOnce({
                ...queued,
                status: "processing",
                lidarrRef: "remote",
                metadata: { source: "lidarr-auto-grab" },
            });
            const res = createRes();
            await deleteJobHandler(cancellationRequest(role), res);
            expect(res.statusCode).toBe(409);
            expect(res.body.error).toContain("Manage in Lidarr");
            expect(mockDownloadUpdateMany).not.toHaveBeenCalled();
            expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
            expect(mockClearLidarrQueue).not.toHaveBeenCalled();
        },
    );

    it.each([
        { currentSource: "lidarr" },
        { youtubeAlbumJobId: "old" },
        { youtubeAlbumBrowseId: "MPRE123" },
        { youtubeAlbumJobId: "" },
        { youtubeAlbumStop: false },
        { currentSource: "soulseek" },
        { queuedVia: "song-download-queue", currentSource: "tidal" },
        { source: "lidarr-auto-grab" },
        { spotifyImportJobId: "playlist-work" },
        { downloadType: "spotify_import" },
    ])(
        "does not treat a provider-marked row as unstarted: %p",
        async (metadata) => {
            mockDownloadFindFirst.mockResolvedValueOnce({
                ...queued,
                metadata: { ...queued.metadata, ...metadata },
            });
            const res = createRes();
            await deleteJobHandler(cancellationRequest(), res);
            expect(res.statusCode).toBe(409);
            expect(mockDownloadUpdateMany).not.toHaveBeenCalled();
        },
    );

    it("checks the original queue metadata even during the same timestamp", async () => {
        mockTransaction.mockImplementation((operation) => operation(prisma));
        const updated = {
            ...queued,
            metadata: { ...queued.metadata, currentSource: "youtube" },
        };
        mockDownloadFindFirst
            .mockResolvedValueOnce(queued)
            .mockResolvedValueOnce(updated);
        mockDownloadUpdateMany.mockImplementationOnce(({ where }) => ({
            count: where.metadata?.equals ? 0 : 1,
        }));
        const res = createRes();
        await deleteJobHandler(cancellationRequest(), res);
        expect(res.statusCode).toBe(409);
        expect(mockDownloadUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    metadata: { equals: queued.metadata },
                    type: "album",
                }),
            }),
        );
    });

    it("reports completion winning the cancellation race", async () => {
        mockTransaction.mockImplementation((operation) => operation(prisma));
        mockDownloadFindFirst
            .mockResolvedValueOnce(queued)
            .mockResolvedValueOnce({ ...queued, status: "completed" });
        mockDownloadUpdateMany.mockResolvedValueOnce({ count: 0 });
        const res = createRes();
        await deleteJobHandler(cancellationRequest(), res);
        expect(res.statusCode).toBe(409);
        expect(mockDownloadDeleteMany).not.toHaveBeenCalled();
    });

    it("uses one approval lookup per page to identify protected downloads", async () => {
        mockDownloadFindMany.mockResolvedValueOnce([
            queued,
            { ...queued, id: "shared" },
            {
                ...queued,
                id: "external",
                status: "processing",
                lidarrRef: "id",
            },
            { ...queued, id: "inline", startedAt: new Date() },
        ]);
        mockApprovedGroups.mockResolvedValueOnce([{ downloadJobId: "shared" }]);
        const res = createRes();
        await listJobsHandler({ ...cancellationRequest(), query: {} }, res);
        expect(
            res.body.map((job: { cancelAction: string }) => job.cancelAction),
        ).toEqual(["cancel", "shared", "lidarr", "unavailable"]);
        expect(mockApprovedGroups).toHaveBeenCalledTimes(1);
    });

    it.each(["pending", "processing"])(
        "offers no stop for a %s song download",
        async (status) => {
            const songs = ["tidal", "youtube"].map((currentSource) => ({
                ...queued,
                id: currentSource,
                type: "track",
                status,
                startedAt: status === "processing" ? new Date() : null,
                metadata: {
                    queuedVia: "song-download-queue",
                    currentSource,
                    downloadType: "library",
                },
            }));
            mockDownloadFindMany.mockResolvedValueOnce(songs);
            const res = createRes();
            await listJobsHandler({ ...cancellationRequest(), query: {} }, res);
            expect(
                res.body.map(
                    (job: { cancelAction: string }) => job.cancelAction,
                ),
            ).toEqual(["unavailable", "unavailable"]);
        },
    );

    it("lists jobs with default discovery filtering and cleared exclusion", async () => {
        mockDownloadFindMany.mockResolvedValueOnce([
            {
                id: "job-library",
                metadata: { downloadType: "library" },
            },
            {
                id: "job-discovery",
                metadata: { downloadType: "discovery" },
            },
        ]);

        const req = {
            query: {},
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await listJobsHandler(req, res);

        expect(mockDownloadFindMany).toHaveBeenCalledWith({
            where: { userId: "user-1", cleared: false },
            orderBy: { createdAt: "desc" },
            take: 50,
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual([
            {
                id: "job-library",
                metadata: { downloadType: "library" },
            },
        ]);
    });

    it("lists jobs with explicit includeCleared and includeDiscovery", async () => {
        mockDownloadFindMany.mockResolvedValueOnce([
            { id: "job-1", metadata: { downloadType: "library" } },
            { id: "job-2", metadata: { downloadType: "discovery" } },
        ]);

        const req = {
            query: {
                includeCleared: "true",
                includeDiscovery: "true",
                status: "processing",
                limit: "10",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await listJobsHandler(req, res);

        expect(mockDownloadFindMany).toHaveBeenCalledWith({
            where: { userId: "user-1", status: "processing" },
            orderBy: { createdAt: "desc" },
            take: 10,
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(2);
    });

    it.each([
        ["99999999", 200],
        ["abc", 50],
        ["25", 25],
    ])("bounds the download-job limit %s to %i", async (queryLimit, take) => {
        const req = {
            query: { limit: queryLimit },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await listJobsHandler(req, res);

        expect(mockDownloadFindMany).toHaveBeenLastCalledWith({
            where: { userId: "user-1", cleared: false },
            orderBy: { createdAt: "desc" },
            take,
        });
        expect(res.statusCode).toBe(200);
    });

    it("validates keep-track payload", async () => {
        const req = {
            body: {},
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await keepTrackHandler(req, res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: "Missing discoveryTrackId" });
    });

    it("returns 404 when keep-track target is missing", async () => {
        const txDiscoveryFindFirst = jest.fn().mockResolvedValueOnce(null);
        const txDiscoveryUpdate = jest.fn();
        const txDownloadCreate = jest.fn();
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                discoveryTrack: {
                    findFirst: txDiscoveryFindFirst,
                    update: txDiscoveryUpdate,
                },
                downloadJob: { create: txDownloadCreate },
            }),
        );

        const req = {
            body: { discoveryTrackId: "disc-track-1" },
            user: { id: "user-1", role: "admin" },
        } as any;
        const res = createRes();

        await keepTrackHandler(req, res);

        expect(txDiscoveryFindFirst).toHaveBeenCalledWith({
            where: {
                id: "disc-track-1",
                discoveryAlbum: { userId: "user-1" },
            },
            include: { discoveryAlbum: true },
        });
        expect(txDiscoveryUpdate).not.toHaveBeenCalled();
        expect(txDownloadCreate).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Discovery track not found" });
    });

    it("does not mutate a discovery track owned by another user", async () => {
        const txDiscoveryFindFirst = jest.fn().mockResolvedValueOnce(null);
        const txDiscoveryUpdate = jest.fn();
        const txDownloadCreate = jest.fn();
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                discoveryTrack: {
                    findFirst: txDiscoveryFindFirst,
                    update: txDiscoveryUpdate,
                },
                downloadJob: { create: txDownloadCreate },
            }),
        );

        const req = {
            body: { discoveryTrackId: "other-user-track" },
            user: { id: "attacker-admin", role: "admin" },
        } as any;
        const res = createRes();

        await keepTrackHandler(req, res);

        expect(txDiscoveryFindFirst).toHaveBeenCalledWith({
            where: {
                id: "other-user-track",
                discoveryAlbum: { userId: "attacker-admin" },
            },
            include: { discoveryAlbum: true },
        });
        expect(txDiscoveryUpdate).not.toHaveBeenCalled();
        expect(txDownloadCreate).not.toHaveBeenCalled();
        expect(mockDiscoveryUpdate).not.toHaveBeenCalled();
        expect(mockDownloadCreate).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Discovery track not found" });
    });

    it("creates follow-up album download when keeping a track and Lidarr is enabled", async () => {
        const discoveryTrack = {
            id: "disc-track-1",
            discoveryAlbum: {
                albumTitle: "Discovery Album",
                artistName: "Discovery Artist",
                rgMbid: "rg-disc-1",
            },
        };
        const txDiscoveryFindFirst = jest
            .fn()
            .mockResolvedValueOnce(discoveryTrack);
        const txDiscoveryUpdate = jest.fn().mockResolvedValueOnce({});
        const txDownloadCreate = jest
            .fn()
            .mockResolvedValueOnce({ id: "keep-job-1" });
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                discoveryTrack: {
                    findFirst: txDiscoveryFindFirst,
                    update: txDiscoveryUpdate,
                },
                downloadJob: { create: txDownloadCreate },
            }),
        );
        mockLidarrIsEnabled.mockResolvedValueOnce(true);

        const req = {
            body: { discoveryTrackId: "disc-track-1" },
            user: { id: "user-1", role: "admin" },
        } as any;
        const res = createRes();

        await keepTrackHandler(req, res);

        expect(mockTransaction).toHaveBeenCalledTimes(1);
        expect(txDiscoveryUpdate).toHaveBeenCalledWith({
            where: { id: "disc-track-1" },
            data: { userKept: true },
        });
        expect(txDownloadCreate).toHaveBeenCalledWith({
            data: {
                userId: "user-1",
                subject: "Discovery Album by Discovery Artist",
                type: "album",
                targetMbid: "rg-disc-1",
                status: "pending",
            },
        });
        expect(mockDiscoveryUpdate).not.toHaveBeenCalled();
        expect(mockDownloadCreate).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message:
                "Track marked as kept. Full album will be downloaded to permanent library.",
            downloadJobId: "keep-job-1",
        });
    });

    it("returns manual follow-up message when keeping a track without Lidarr", async () => {
        const txDiscoveryFindFirst = jest.fn().mockResolvedValueOnce({
            id: "disc-track-2",
            discoveryAlbum: {
                albumTitle: "Discovery Album",
                artistName: "Discovery Artist",
                rgMbid: "rg-disc-2",
            },
        });
        const txDiscoveryUpdate = jest.fn().mockResolvedValueOnce({});
        const txDownloadCreate = jest.fn();
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                discoveryTrack: {
                    findFirst: txDiscoveryFindFirst,
                    update: txDiscoveryUpdate,
                },
                downloadJob: { create: txDownloadCreate },
            }),
        );
        mockLidarrIsEnabled.mockResolvedValueOnce(false);

        const req = {
            body: { discoveryTrackId: "disc-track-2" },
            user: { id: "user-1", role: "admin" },
        } as any;
        const res = createRes();

        await keepTrackHandler(req, res);

        expect(txDiscoveryUpdate).toHaveBeenCalledWith({
            where: { id: "disc-track-2" },
            data: { userKept: true },
        });
        expect(txDownloadCreate).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message:
                "Track marked as kept. Please add the full album manually to your /music folder.",
        });
    });

    it("returns 500 when listing failed albums throws", async () => {
        mockUnavailableFindMany.mockRejectedValueOnce(
            new Error("db unavailable"),
        );

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await failedListHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to list failed albums" });
    });

    it("returns 500 when dismissing a failed album throws", async () => {
        mockUnavailableFindFirst.mockResolvedValueOnce({
            id: "failed-1",
            userId: "user-1",
        });
        mockUnavailableDelete.mockRejectedValueOnce(new Error("delete failed"));

        const req = {
            params: { id: "failed-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await failedDismissHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to delete failed album" });
    });

    it("schedules single album jobs through the durable queue", async () => {
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                $queryRaw: jest.fn().mockResolvedValue([]),
                downloadJob: {
                    create: jest.fn().mockResolvedValue({
                        id: "job-throw",
                        status: "pending",
                    }),
                },
            }),
        );
        const req = {
            body: {
                type: "album",
                mbid: "rg-throw",
                subject: "Artist - Album",
                artistName: "Artist",
                albumTitle: "Album",
            },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await createJobHandler(req, res);
        await flushAsyncWork();

        expect(res.statusCode).toBe(200);
        expect(mockEnqueueAlbumDownloadInBackground).toHaveBeenCalledWith({
            jobId: "job-throw",
            type: "album",
            mbid: "rg-throw",
            subject: "Artist - Album",
            artistName: "Artist",
            albumTitle: "Album",
        });
    });

    it("returns 500 when fetching a job throws", async () => {
        mockDownloadFindFirst.mockRejectedValueOnce(new Error("query failure"));

        const req = {
            params: { id: "job-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await getJobHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get download job" });
    });

    it("returns 404 when patch target does not exist", async () => {
        mockDownloadFindFirst.mockResolvedValueOnce(null);

        const req = {
            params: { id: "missing" },
            body: { status: "failed" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await patchJobHandler(req, res);

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Download job not found" });
    });

    it("returns 500 when patch update throws", async () => {
        mockDownloadFindFirst.mockResolvedValueOnce({
            ...queued,
            metadata: null,
        });
        mockPatch.mockRejectedValueOnce(new Error("update failed"));

        const req = {
            params: { id: "job-1" },
            body: { status: "failed" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await patchJobHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to update download job" });
    });

    it("returns a safe error when cancellation fails", async () => {
        mockTransaction.mockRejectedValueOnce(new Error("delete exploded"));

        const req = {
            params: { id: "job-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await deleteJobHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to cancel download",
        });
    });

    it("returns 500 when listing jobs throws", async () => {
        mockDownloadFindMany.mockRejectedValueOnce(new Error("list failed"));

        const req = {
            query: {},
            user: { id: "user-1" },
        } as any;
        const res = createRes();

        await listJobsHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to list download jobs" });
    });

    it("returns 500 when keep-track persistence fails", async () => {
        const txDiscoveryFindFirst = jest.fn().mockResolvedValueOnce({
            id: "disc-track-3",
            discoveryAlbum: {
                albumTitle: "Discovery Album",
                artistName: "Discovery Artist",
                rgMbid: "rg-disc-3",
            },
        });
        const txDiscoveryUpdate = jest
            .fn()
            .mockRejectedValueOnce(new Error("update failed"));
        const txDownloadCreate = jest.fn();
        mockTransaction.mockImplementationOnce(async (callback: any) =>
            callback({
                discoveryTrack: {
                    findFirst: txDiscoveryFindFirst,
                    update: txDiscoveryUpdate,
                },
                downloadJob: { create: txDownloadCreate },
            }),
        );

        const req = {
            body: { discoveryTrackId: "disc-track-3" },
            user: { id: "user-1", role: "admin" },
        } as any;
        const res = createRes();

        await keepTrackHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to keep track" });
        expect(txDownloadCreate).not.toHaveBeenCalled();
    });
});
