jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: any, _res: any, next: () => void) => next(),
    requireAdmin: (req: any, res: any, next: () => void) => {
        if (!req.user || req.user.role !== "admin") {
            return res.status(403).json({ error: "Admin access required" });
        }
        next();
    },
}));

jest.mock("../../utils/playlistLogger", () => ({ sessionLog: jest.fn() }));
const mockLogger = {
    child() {
        return this;
    },
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};
jest.mock("../../utils/logger", () => ({ logger: mockLogger }));

const notificationService = {
    getForUser: jest.fn(),
    getUnreadCount: jest.fn(),
    markAsRead: jest.fn(),
    markAllAsRead: jest.fn(),
    clear: jest.fn(),
    clearAll: jest.fn(),
};
jest.mock("../../services/notificationService", () => ({
    notificationService,
}));

const prisma = {
    $transaction: jest.fn(),
    $connect: jest.fn(async () => {}),
    downloadJob: {
        findMany: jest.fn(),
        updateMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
    },
    playlist: {
        findUnique: jest.fn(),
    },
    playlistPendingTrack: {
        findUnique: jest.fn(),
    },
};
jest.mock("../../utils/db", () => ({
    prisma,
}));

const soulseekService = {
    searchTrack: jest.fn(),
    downloadBestMatch: jest.fn(),
    searchAndDownloadBatch: jest.fn(),
};
jest.mock("../../services/soulseek", () => ({
    soulseekService,
}));

const getSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings,
}));

const requestCoalescedLibraryScan = jest.fn();
jest.mock("../../services/coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan,
}));

const simpleDownloadManager = {
    startDownload: jest.fn(),
};
jest.mock("../../services/simpleDownloadManager", () => ({
    simpleDownloadManager,
}));

const enqueueAlbumDownload = jest.fn();
jest.mock("../../workers/queues", () => ({
    albumDownloadQueue: {
        add: (_name: string, payload: unknown) => enqueueAlbumDownload(payload),
    },
}));

import router from "../notifications";
import { requireAdmin } from "../../middleware/auth";

type HttpMethod = "get" | "post" | "put" | "delete";
const MAX_ROUTE_HANDLERS = 4;

function getRouteLayer(path: string, method: HttpMethod) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer) {
        throw new Error(`${method.toUpperCase()} route not found: ${path}`);
    }
    return layer;
}

function getHandler(path: string, method: HttpMethod) {
    const layer = getRouteLayer(path, method);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

async function invokeRouteStack(
    path: string,
    method: HttpMethod,
    req: any,
    res: any,
) {
    const { stack } = getRouteLayer(path, method).route;
    if (stack.length > MAX_ROUTE_HANDLERS) {
        throw new Error(`Too many route handlers: ${stack.length}`);
    }
    for (let index = 0; index < MAX_ROUTE_HANDLERS; index += 1) {
        const entry = stack[index];
        if (!entry) {
            return;
        }
        let nextCalled = false;
        await entry.handle(req, res, () => {
            nextCalled = true;
        });
        if (!nextCalled) {
            return;
        }
    }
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
}

async function captureUnhandledRejections(
    run: () => Promise<void>,
): Promise<unknown[]> {
    const rejections: unknown[] = [];
    const capture = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", capture);
    try {
        await run();
        await flushAsyncWork();
        return rejections;
    } finally {
        process.off("unhandledRejection", capture);
    }
}

function prepareImportJob(id: string, targetMbid: string): void {
    prisma.downloadJob.findFirst.mockResolvedValueOnce({
        id: `job-${id}`,
        userId: "u1",
        subject: "Artist - Album",
        type: "album",
        targetMbid,
        artistMbid: "artist-mbid",
        metadata: {
            downloadType: "spotify_import",
            artistName: "Artist",
            albumTitle: "Album",
        },
    });
    prisma.downloadJob.create.mockResolvedValueOnce({
        id: `job-new-${id}`,
        metadata: {},
    });
}

function prepareSpotifyImportFallback(id: string): void {
    prepareImportJob(id, `mbid-${id}`);
    getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
    soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
        successful: 0,
        files: [],
    });
}

describe("notifications route runtime", () => {
    const getNotifications = getHandler("/", "get");
    const getUnreadCount = getHandler("/unread-count", "get");
    const markRead = getHandler("/:id/read", "post");
    const markAllRead = getHandler("/read-all", "post");
    const clearOne = getHandler("/:id/clear", "post");
    const clearAll = getHandler("/clear-all", "post");
    const getDownloadHistory = getHandler("/downloads/history", "get");
    const getActiveDownloads = getHandler("/downloads/active", "get");
    const clearDownload = getHandler("/downloads/:id/clear", "post");
    const clearAllDownloads = getHandler("/downloads/clear-all", "post");
    const retryDownload = getHandler("/downloads/:id/retry", "post");

    beforeEach(() => {
        jest.clearAllMocks();
        prisma.$transaction.mockImplementation(async (callback) =>
            callback(prisma),
        );

        notificationService.getForUser.mockResolvedValue([{ id: "n1" }]);
        notificationService.getUnreadCount.mockResolvedValue(3);
        notificationService.markAsRead.mockResolvedValue(undefined);
        notificationService.markAllAsRead.mockResolvedValue(undefined);
        notificationService.clear.mockResolvedValue(undefined);
        notificationService.clearAll.mockResolvedValue(undefined);

        prisma.downloadJob.findMany.mockResolvedValue([]);
        prisma.downloadJob.updateMany.mockResolvedValue({ count: 1 });
        prisma.downloadJob.findUnique.mockResolvedValue({ metadata: {} });
        prisma.downloadJob.findFirst.mockResolvedValue(null);
        prisma.downloadJob.update.mockResolvedValue({});
        prisma.downloadJob.create.mockResolvedValue({
            id: "job-new",
            metadata: {},
        });

        prisma.playlist.findUnique.mockResolvedValue({
            id: "pl-1",
            userId: "u1",
        });
        prisma.playlistPendingTrack.findUnique.mockResolvedValue({
            id: "pt-1",
            spotifyArtist: "Artist",
            spotifyTitle: "Title",
            spotifyAlbum: "Unknown Album",
            albumMbid: null,
            artistMbid: null,
        });

        getSystemSettings.mockResolvedValue({
            musicPath: null,
            soulseekUsername: null,
            soulseekPassword: null,
            soulseekConcurrentDownloads: 4,
        });

        soulseekService.searchTrack.mockResolvedValue({
            found: false,
            allMatches: [],
        });
        soulseekService.downloadBestMatch.mockResolvedValue({
            success: true,
            filePath: "/tmp/song.mp3",
        });
        soulseekService.searchAndDownloadBatch.mockResolvedValue({
            successful: 0,
            files: [],
        });
        requestCoalescedLibraryScan.mockResolvedValue(undefined);
        simpleDownloadManager.startDownload.mockResolvedValue({
            success: true,
            error: null,
        });
        enqueueAlbumDownload.mockResolvedValue(undefined);
    });

    it("requires admin authorization for download retries", () => {
        const middlewares = getRouteLayer(
            "/downloads/:id/retry",
            "post",
        ).route.stack.map((entry: { handle: unknown }) => entry.handle);

        expect(middlewares).toContain(requireAdmin);
    });

    it("rejects non-admin download retries before downloads or writes", async () => {
        const req = {
            user: { id: "u1", role: "user" },
            params: { id: "job-1" },
        } as any;
        const res = createRes();

        await invokeRouteStack("/downloads/:id/retry", "post", req, res);

        expect(res.statusCode).toBe(403);
        expect(res.body).toEqual({ error: "Admin access required" });
        expect(soulseekService.downloadBestMatch).not.toHaveBeenCalled();
        expect(soulseekService.searchAndDownloadBatch).not.toHaveBeenCalled();
        expect(simpleDownloadManager.startDownload).not.toHaveBeenCalled();
        expect(enqueueAlbumDownload).not.toHaveBeenCalled();
        expect(prisma.downloadJob.updateMany).not.toHaveBeenCalled();
        expect(prisma.downloadJob.update).not.toHaveBeenCalled();
        expect(prisma.downloadJob.create).not.toHaveBeenCalled();
    });

    it("routes an admin generic album retry through the durable queue", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-generic",
            userId: "u1",
            subject: "Artist - Album",
            type: "album",
            targetMbid: "album-mbid",
            artistMbid: "artist-mbid",
            metadata: {
                albumTitle: "Album",
                artistName: "Artist",
                expectedTracks: 12,
                noFallback: true,
                downloadId: "old",
                source: "lidarr-auto-grab",
                currentSource: "youtube",
                youtubeAlbumJobId: "old-album",
                lidarrAlbumId: 45,
                interactiveDownload: true,
            },
        });
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-generic",
            metadata: {},
        });
        let resolveDispatch!: () => void;
        enqueueAlbumDownload.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveDispatch = resolve;
                }),
        );
        const req = {
            user: { id: "u1", role: "admin" },
            params: { id: "job-generic" },
        } as any;
        const res = createRes();

        const retryPromise = invokeRouteStack(
            "/downloads/:id/retry",
            "post",
            req,
            res,
        );
        await flushAsyncWork();

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            newJobId: "job-new-generic",
            error: null,
        });
        expect(enqueueAlbumDownload).toHaveBeenCalledWith({
            jobId: "job-new-generic",
            type: "album",
            mbid: "album-mbid",
            subject: "Artist - Album",
            artistName: "Artist",
            artistMbid: "artist-mbid",
            albumTitle: "Album",
        });
        expect(prisma.downloadJob.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    metadata: expect.objectContaining({
                        queuedVia: "album-download-queue",
                    }),
                }),
            }),
        );
        expect(
            prisma.downloadJob.create.mock.calls[0][0].data.metadata,
        ).toEqual({
            artistName: "Artist",
            albumTitle: "Album",
            expectedTracks: 12,
            noFallback: true,
            queuedVia: "album-download-queue",
            statusText: "Queued",
        });
        resolveDispatch();
        await retryPromise;
        await flushAsyncWork();
        expect(simpleDownloadManager.startDownload).not.toHaveBeenCalled();
    });

    it("observes a generic album queue admission rejection", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-generic-failed",
            userId: "u1",
            subject: "Artist - Album",
            type: "album",
            targetMbid: "album-mbid",
            artistMbid: "artist-mbid",
            metadata: { albumTitle: "Album" },
        });
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-generic-failed",
            metadata: {},
        });
        const enqueueError = new Error("provider token=queue-secret");
        enqueueAlbumDownload.mockRejectedValueOnce(enqueueError);
        const req = {
            user: { id: "u1", role: "admin" },
            params: { id: "job-generic-failed" },
        } as any;
        const res = createRes();

        await retryDownload(req, res);
        await flushAsyncWork();

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            newJobId: "job-new-generic-failed",
            error: null,
        });
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-generic-failed",
                    status: "pending",
                }),
                data: {
                    metadata: {
                        statusText: "Queue admission failed — retrying",
                    },
                },
            }),
        );
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(
            "queue-secret",
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Album download enqueue failed",
            { jobId: "job-new-generic-failed" },
        );
        expect(simpleDownloadManager.startDownload).not.toHaveBeenCalled();
    });

    it("keeps generic artist retries on the simple download manager", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-artist",
            userId: "u1",
            subject: "Artist Name",
            type: "artist",
            targetMbid: "artist-target-mbid",
            artistMbid: "artist-mbid",
            metadata: { queuedVia: "artist-download-expansion" },
        });
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-artist",
            metadata: {},
        });
        const req = {
            user: { id: "u1", role: "admin" },
            params: { id: "job-artist" },
        } as any;
        const res = createRes();

        await retryDownload(req, res);

        expect(prisma.downloadJob.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                status: "processing",
                startedAt: expect.any(Date),
            }),
        });
        expect(simpleDownloadManager.startDownload).toHaveBeenCalledWith(
            "job-new-artist",
            "Artist Name",
            "Artist Name",
            "artist-target-mbid",
            "u1",
            false,
        );
        expect(enqueueAlbumDownload).not.toHaveBeenCalled();
        expect(res.body).toEqual({
            success: true,
            newJobId: "job-new-artist",
            error: null,
        });
    });

    it("handles notification listing/read/clear endpoints", async () => {
        const req = { user: { id: "u1" }, params: { id: "n1" } } as any;

        const listRes = createRes();
        await getNotifications(req, listRes);
        expect(listRes.statusCode).toBe(200);
        expect(listRes.body).toEqual([{ id: "n1" }]);

        const unreadRes = createRes();
        await getUnreadCount(req, unreadRes);
        expect(unreadRes.statusCode).toBe(200);
        expect(unreadRes.body).toEqual({ count: 3 });

        const readRes = createRes();
        await markRead(req, readRes);
        expect(readRes.statusCode).toBe(200);
        expect(notificationService.markAsRead).toHaveBeenCalledWith("n1", "u1");

        const readAllRes = createRes();
        await markAllRead(req, readAllRes);
        expect(readAllRes.statusCode).toBe(200);
        expect(notificationService.markAllAsRead).toHaveBeenCalledWith("u1");

        const clearRes = createRes();
        await clearOne(req, clearRes);
        expect(clearRes.statusCode).toBe(200);
        expect(notificationService.clear).toHaveBeenCalledWith("n1", "u1");

        const clearAllRes = createRes();
        await clearAll(req, clearAllRes);
        expect(clearAllRes.statusCode).toBe(200);
        expect(notificationService.clearAll).toHaveBeenCalledWith("u1");
    });

    it("maps notification endpoint failures to 500 responses", async () => {
        const req = { user: { id: "u1" }, params: { id: "n1" } } as any;

        notificationService.getForUser.mockRejectedValueOnce(new Error("boom"));
        const listErrRes = createRes();
        await getNotifications(req, listErrRes);
        expect(listErrRes.statusCode).toBe(500);
        expect(listErrRes.body).toEqual({
            error: "Failed to fetch notifications",
        });

        notificationService.getUnreadCount.mockRejectedValueOnce(
            new Error("boom"),
        );
        const unreadErrRes = createRes();
        await getUnreadCount(req, unreadErrRes);
        expect(unreadErrRes.statusCode).toBe(500);
        expect(unreadErrRes.body).toEqual({
            error: "Failed to fetch unread count",
        });

        notificationService.markAsRead.mockRejectedValueOnce(new Error("boom"));
        const readErrRes = createRes();
        await markRead(req, readErrRes);
        expect(readErrRes.statusCode).toBe(500);
        expect(readErrRes.body).toEqual({
            error: "Failed to mark notification as read",
        });

        notificationService.markAllAsRead.mockRejectedValueOnce(
            new Error("boom"),
        );
        const readAllErrRes = createRes();
        await markAllRead(req, readAllErrRes);
        expect(readAllErrRes.statusCode).toBe(500);
        expect(readAllErrRes.body).toEqual({
            error: "Failed to mark all notifications as read",
        });

        notificationService.clear.mockRejectedValueOnce(new Error("boom"));
        const clearErrRes = createRes();
        await clearOne(req, clearErrRes);
        expect(clearErrRes.statusCode).toBe(500);
        expect(clearErrRes.body).toEqual({
            error: "Failed to clear notification",
        });

        notificationService.clearAll.mockRejectedValueOnce(new Error("boom"));
        const clearAllErrRes = createRes();
        await clearAll(req, clearAllErrRes);
        expect(clearAllErrRes.statusCode).toBe(500);
        expect(clearAllErrRes.body).toEqual({
            error: "Failed to clear all notifications",
        });

        prisma.downloadJob.findMany.mockRejectedValueOnce(new Error("boom"));
        const historyErrRes = createRes();
        await getDownloadHistory({ user: { id: "u1" } } as any, historyErrRes);
        expect(historyErrRes.statusCode).toBe(500);
        expect(historyErrRes.body).toEqual({
            error: "Failed to fetch download history",
        });

        prisma.downloadJob.findMany.mockRejectedValueOnce(new Error("boom"));
        const activeErrRes = createRes();
        await getActiveDownloads({ user: { id: "u1" } } as any, activeErrRes);
        expect(activeErrRes.statusCode).toBe(500);
        expect(activeErrRes.body).toEqual({
            error: "Failed to fetch active downloads",
        });

        prisma.downloadJob.updateMany.mockRejectedValueOnce(new Error("boom"));
        const clearDownloadErrRes = createRes();
        await clearDownload(
            { user: { id: "u1" }, params: { id: "job-1" } } as any,
            clearDownloadErrRes,
        );
        expect(clearDownloadErrRes.statusCode).toBe(500);
        expect(clearDownloadErrRes.body).toEqual({
            error: "Failed to clear download",
        });

        prisma.downloadJob.updateMany.mockRejectedValueOnce(new Error("boom"));
        const clearAllDownloadsErrRes = createRes();
        await clearAllDownloads(
            { user: { id: "u1" } } as any,
            clearAllDownloadsErrRes,
        );
        expect(clearAllDownloadsErrRes.statusCode).toBe(500);
        expect(clearAllDownloadsErrRes.body).toEqual({
            error: "Failed to clear all downloads",
        });
    });

    it("deduplicates download history by subject and limits output", async () => {
        prisma.downloadJob.findMany.mockResolvedValue(
            Array.from({ length: 55 }).flatMap((_, i) => [
                {
                    id: `job-${i}-new`,
                    subject: `Album-${i}`,
                    status: "failed",
                },
                {
                    id: `job-${i}-old`,
                    subject: `Album-${i}`,
                    status: "completed",
                },
            ]),
        );

        const req = { user: { id: "u1" } } as any;
        const res = createRes();
        await getDownloadHistory(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toHaveLength(50);
        expect(res.body[0].id).toBe("job-0-new");
    });

    it("fetches active downloads and clears download history entries", async () => {
        prisma.downloadJob.findMany.mockResolvedValueOnce([
            { id: "active-1", status: "processing" },
        ]);

        const activeReq = { user: { id: "u1" } } as any;
        const activeRes = createRes();
        await getActiveDownloads(activeReq, activeRes);
        expect(activeRes.statusCode).toBe(200);
        expect(activeRes.body).toEqual([
            {
                id: "active-1",
                status: "processing",
                cancelAction: "unavailable",
            },
        ]);
        expect(prisma.downloadJob.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                take: 200,
                where: {
                    userId: "u1",
                    status: { in: ["pending", "processing"] },
                    cleared: false,
                },
            }),
        );

        const clearReq = { user: { id: "u1" }, params: { id: "job-1" } } as any;
        const clearRes = createRes();
        await clearDownload(clearReq, clearRes);
        expect(clearRes.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith({
            where: {
                id: "job-1",
                userId: "u1",
                OR: [
                    {
                        status: {
                            in: [
                                "completed",
                                "failed",
                                "exhausted",
                                "processing",
                            ],
                        },
                    },
                    { status: "pending", startedAt: { not: null } },
                ],
            },
            data: { cleared: true },
        });

        const clearAllReq = { user: { id: "u1" } } as any;
        const clearAllRes = createRes();
        await clearAllDownloads(clearAllReq, clearAllRes);
        expect(clearAllRes.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith({
            where: {
                userId: "u1",
                status: { in: ["completed", "failed", "exhausted"] },
                cleared: false,
            },
            data: { cleared: true },
        });
    });

    it.each([new Date(), null])(
        "dismisses pending Soulseek only when startedAt is set (%s)",
        async (startedAt) => {
            const job = {
                id: "job",
                status: "pending",
                startedAt,
                metadata: { currentSource: "soulseek" },
                cleared: false,
            };
            const req = { user: { id: "u1" }, params: { id: job.id } };
            prisma.downloadJob.findMany.mockImplementation(({ where }) =>
                job.cleared === where.cleared ? [job] : [],
            );
            prisma.downloadJob.updateMany.mockImplementationOnce(
                ({ where, data }) => {
                    const eligible = where.OR?.some(
                        (filter: {
                            status: string;
                            startedAt?: { not: null };
                        }) =>
                            filter.status === job.status &&
                            filter.startedAt?.not !== job.startedAt,
                    );
                    if (eligible) Object.assign(job, data);
                    return { count: eligible ? 1 : 0 };
                },
            );
            const before = createRes();
            await getActiveDownloads(req, before);
            expect(JSON.parse(JSON.stringify(before.body))[0].startedAt).toBe(
                startedAt?.toISOString() ?? null,
            );
            const res = createRes();
            await clearDownload(req, res);
            expect(
                prisma.downloadJob.updateMany.mock.calls[0][0].where,
            ).toStrictEqual({
                id: job.id,
                userId: "u1",
                OR: [
                    {
                        status: {
                            in: [
                                "completed",
                                "failed",
                                "exhausted",
                                "processing",
                            ],
                        },
                    },
                    { status: "pending", startedAt: { not: null } },
                ],
            });
            expect(res.statusCode).toBe(startedAt ? 200 : 404);
            const after = createRes();
            await getActiveDownloads(req, after);
            expect(after.body).toHaveLength(startedAt ? 0 : 1);
            expect(job.status).toBe("pending");
        },
    );

    it("does not confirm dismissal if no eligible row belongs to this listener", async () => {
        prisma.downloadJob.updateMany.mockResolvedValueOnce({ count: 0 });
        const res = createRes();
        await clearDownload(
            { user: { id: "u1" }, params: { id: "protected" } } as any,
            res,
        );
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({
            error: "Download not found or not dismissible",
        });
    });

    it("returns 404 when retry target is missing", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce(null);
        const req = {
            user: { id: "u1" },
            params: { id: "job-missing" },
        } as any;
        const res = createRes();
        await retryDownload(req, res);

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Download not found or not failed" });
    });

    function prepareTrack(id = "failed") {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id,
            type: "track",
            targetMbid: "album",
            userId: "u1",
            metadata: {
                downloadType: "pending-track-retry",
                playlistId: "pl-1",
                pendingTrackId: "pt-1",
            },
        });
        getSystemSettings.mockResolvedValue({
            musicPath: "/music",
            soulseekUsername: "user",
            soulseekPassword: "pass",
        });
        return { user: { id: "u1", role: "admin" }, params: { id } };
    }

    it("ties a history retry to both the playlist and pending track before touching history", async () => {
        const req = prepareTrack();
        prisma.playlistPendingTrack.findUnique.mockImplementationOnce(
            async ({ where }) =>
                where.playlistId === "pl-1"
                    ? null
                    : { id: "pt-1", spotifyArtist: "Different" },
        );
        const res = createRes();
        await retryDownload(req, res);
        expect(res.statusCode).toBe(404);
        expect(prisma.playlistPendingTrack.findUnique).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "pt-1", playlistId: "pl-1" },
            }),
        );
        expect(prisma.downloadJob.create).not.toHaveBeenCalled();
        expect(prisma.downloadJob.update).not.toHaveBeenCalled();
        expect(soulseekService.searchTrack).not.toHaveBeenCalled();
    });

    it("settles the new job safely if a pending-track search rejects", async () => {
        const req = prepareTrack();
        soulseekService.searchTrack.mockRejectedValueOnce(
            new Error("private-search-detail"),
        );
        const res = createRes();
        await retryDownload(req, res);
        expect(res.statusCode).toBe(500);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "Download exception",
                }),
            }),
        );
        expect(
            JSON.stringify([
                mockLogger.error.mock.calls,
                res.body,
                prisma.downloadJob.updateMany.mock.calls,
            ]),
        ).not.toContain("private-search-detail");
    });

    it("does not fail a successful Spotify retry if the scan cannot be queued", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "old",
            type: "album",
            targetMbid: "album",
            metadata: {
                downloadType: "spotify_import",
                artistName: "Artist",
                albumTitle: "Album",
            },
        });
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
            successful: 1,
            files: ["track"],
        });
        requestCoalescedLibraryScan.mockRejectedValueOnce(
            new Error("private-scan"),
        );
        const res = createRes();
        await retryDownload({ user: { id: "u1" }, params: { id: "old" } }, res);
        await flushAsyncWork();
        expect(res.body.success).toBe(true);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ status: "completed" }),
            }),
        );
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(
            "private-scan",
        );
    });

    it("retries a transient fallback write without repeating the transfer or logging database details", async () => {
        jest.useFakeTimers();
        try {
            prepareSpotifyImportFallback("transient");
            prisma.downloadJob.updateMany.mockRejectedValueOnce(
                new Error("Connection reset: private database detail"),
            );
            await retryDownload(
                { user: { id: "u1" }, params: { id: "job-transient" } },
                createRes(),
            );
            await jest.advanceTimersByTimeAsync(300);
            expect(prisma.downloadJob.updateMany).toHaveBeenCalledTimes(2);
            expect(enqueueAlbumDownload).toHaveBeenCalledTimes(1);
            expect(
                soulseekService.searchAndDownloadBatch,
            ).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining("retrying"),
                { code: "transient" },
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it("requests one scan when a retry confirms an uncertain completion commit", async () => {
        jest.useFakeTimers();
        try {
            const req = prepareTrack();
            soulseekService.searchTrack.mockResolvedValueOnce({
                found: true,
                allMatches: [{ id: "m1" }],
            });
            soulseekService.downloadBestMatch.mockResolvedValueOnce({
                success: true,
                filePath: "track.flac",
            });
            prisma.downloadJob.updateMany
                .mockRejectedValueOnce(new Error("Connection reset"))
                .mockResolvedValueOnce({ count: 0 });
            prisma.downloadJob.findFirst.mockResolvedValue({ id: "job-new" });
            await retryDownload(req, createRes());
            await jest.advanceTimersByTimeAsync(300);
            const { completedAt } =
                prisma.downloadJob.updateMany.mock.calls[0][0].data;
            expect(prisma.downloadJob.findFirst).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        id: "job-new",
                        status: "completed",
                        completedAt,
                    }),
                }),
            );
            expect(soulseekService.downloadBestMatch).toHaveBeenCalledTimes(1);
            expect(requestCoalescedLibraryScan).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    it("does not trigger a scan after losing the original inline retry", async () => {
        const req = prepareTrack();
        soulseekService.searchTrack.mockResolvedValueOnce({
            found: true,
            allMatches: [{ id: "m1" }],
        });
        soulseekService.downloadBestMatch.mockResolvedValueOnce({
            success: true,
            filePath: "track.flac",
        });
        prisma.downloadJob.updateMany.mockResolvedValueOnce({ count: 0 });
        await retryDownload(req, createRes());
        await flushAsyncWork();
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledTimes(1);
        expect(requestCoalescedLibraryScan).not.toHaveBeenCalled();
    });

    it("does not enqueue the Spotify fallback if provider ownership changed", async () => {
        prepareSpotifyImportFallback("replaced");
        prisma.downloadJob.updateMany.mockResolvedValueOnce({ count: 0 });
        await retryDownload(
            { user: { id: "u1" }, params: { id: "job-replaced" } },
            createRes(),
        );
        await flushAsyncWork();
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-replaced",
                    status: "processing",
                    metadata: { path: ["currentSource"], equals: "soulseek" },
                }),
            }),
        );
        expect(enqueueAlbumDownload).not.toHaveBeenCalled();
    });

    it("validates pending-track retry metadata and ownership checks", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-1",
            userId: "u1",
            subject: "Artist - Title",
            type: "track",
            targetMbid: "target-1",
            artistMbid: null,
            metadata: { downloadType: "pending-track-retry" },
        });

        const missingMetaReq = {
            user: { id: "u1" },
            params: { id: "job-1" },
        } as any;
        const missingMetaRes = createRes();
        await retryDownload(missingMetaReq, missingMetaRes);
        expect(missingMetaRes.statusCode).toBe(400);

        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-2",
            userId: "u1",
            subject: "Artist - Title",
            type: "track",
            targetMbid: "target-2",
            artistMbid: null,
            metadata: {
                downloadType: "pending-track-retry",
                playlistId: "pl-1",
                pendingTrackId: "pt-1",
            },
        });
        prisma.playlist.findUnique.mockResolvedValueOnce(null);
        const missingPlaylistReq = {
            user: { id: "u1" },
            params: { id: "job-2" },
        } as any;
        const missingPlaylistRes = createRes();
        await retryDownload(missingPlaylistReq, missingPlaylistRes);
        expect(missingPlaylistRes.statusCode).toBe(404);

        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-3",
            userId: "u1",
            subject: "Artist - Title",
            type: "track",
            targetMbid: "target-3",
            artistMbid: null,
            metadata: {
                downloadType: "pending-track-retry",
                playlistId: "pl-1",
                pendingTrackId: "pt-1",
            },
        });
        prisma.playlist.findUnique.mockResolvedValueOnce({
            id: "pl-1",
            userId: "u1",
        });
        prisma.playlistPendingTrack.findUnique.mockResolvedValueOnce(null);
        const missingPendingReq = {
            user: { id: "u1" },
            params: { id: "job-3" },
        } as any;
        const missingPendingRes = createRes();
        await retryDownload(missingPendingReq, missingPendingRes);
        expect(missingPendingRes.statusCode).toBe(404);
    });

    it("handles pending-track retry precondition failures", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-pending",
            userId: "u1",
            subject: "Artist - Title",
            type: "track",
            targetMbid: "target-pending",
            artistMbid: null,
            metadata: {
                downloadType: "pending-track-retry",
                playlistId: "pl-1",
                pendingTrackId: "pt-1",
            },
        });

        getSystemSettings.mockResolvedValueOnce({ musicPath: null });
        const noPathReq = {
            user: { id: "u1" },
            params: { id: "job-pending" },
        } as any;
        const noPathRes = createRes();
        await retryDownload(noPathReq, noPathRes);
        expect(noPathRes.statusCode).toBe(200);
        expect(noPathRes.body).toEqual({
            success: false,
            newJobId: "job-new",
            error: "Music path not configured",
        });

        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-pending-2",
            userId: "u1",
            subject: "Artist - Title",
            type: "track",
            targetMbid: "target-pending-2",
            artistMbid: null,
            metadata: {
                downloadType: "pending-track-retry",
                playlistId: "pl-1",
                pendingTrackId: "pt-1",
            },
        });
        getSystemSettings.mockResolvedValueOnce({
            musicPath: "/music",
            soulseekUsername: null,
            soulseekPassword: null,
        });
        const noCredsReq = {
            user: { id: "u1" },
            params: { id: "job-pending-2" },
        } as any;
        const noCredsRes = createRes();
        await retryDownload(noCredsReq, noCredsRes);
        expect(noCredsRes.statusCode).toBe(200);
        expect(noCredsRes.body.error).toBe(
            "Soulseek credentials not configured",
        );
    });

    it("returns a pending-track search miss", async () => {
        const req = prepareTrack("job-pending-search");
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-search",
            metadata: {},
        });
        soulseekService.searchTrack.mockResolvedValueOnce({
            found: false,
            allMatches: [],
        });

        const noMatchRes = createRes();
        await retryDownload(req, noMatchRes);
        expect(noMatchRes.statusCode).toBe(200);
        expect(noMatchRes.body).toEqual({
            success: false,
            newJobId: "job-new-search",
            error: "No matching files found",
        });
    });

    it("completes an owned pending track and requests the scan", async () => {
        const req = prepareTrack("job-pending-success");
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-success",
            metadata: {},
        });
        soulseekService.searchTrack.mockResolvedValueOnce({
            found: true,
            allMatches: [{ id: "m1" }],
        });
        soulseekService.downloadBestMatch.mockResolvedValueOnce({
            success: true,
            filePath: "/music/Artist/Album/track.flac",
        });

        const successRes = createRes();
        await retryDownload(req, successRes);
        await flushAsyncWork();
        expect(successRes.statusCode).toBe(200);
        expect(successRes.body).toEqual({
            success: true,
            newJobId: "job-new-success",
        });
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-success",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "completed",
                    metadata: expect.objectContaining({
                        filePath: "/music/Artist/Album/track.flac",
                    }),
                }),
            }),
        );
        expect(requestCoalescedLibraryScan).toHaveBeenCalledWith(
            "u1",
            "retry-pending-track",
        );
    });

    it("sanitizes a failed pending-track result", async () => {
        const req = prepareTrack("job-pending-failed");
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-failed",
            metadata: {},
        });
        soulseekService.searchTrack.mockResolvedValueOnce({
            found: true,
            allMatches: [{ id: "m1" }],
        });
        soulseekService.downloadBestMatch.mockResolvedValueOnce({
            success: false,
            error: "private-provider-details",
        });

        const failedRes = createRes();
        await retryDownload(req, failedRes);
        await flushAsyncWork();
        expect(failedRes.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-failed",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "Download failed",
                }),
            }),
        );
    });

    it("sanitizes a rejected pending-track download", async () => {
        const req = prepareTrack("job-pending-throw");
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-throw",
            metadata: {},
        });
        soulseekService.searchTrack.mockResolvedValueOnce({
            found: true,
            allMatches: [{ id: "m1" }],
        });
        const pendingRawError =
            "ECONNRESET soulseek-internal token=pending-secret";
        soulseekService.downloadBestMatch.mockRejectedValueOnce(
            new Error(pendingRawError),
        );

        const throwRes = createRes();
        await retryDownload(req, throwRes);
        await flushAsyncWork();
        expect(throwRes.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-throw",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "Download exception",
                }),
            }),
        );
        expect(
            JSON.stringify(prisma.downloadJob.updateMany.mock.calls),
        ).not.toContain(pendingRawError);
    });

    it("logs when pending-track failure persistence rejects", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-pending-persistence-failed",
            userId: "u1",
            subject: "Artist - Title",
            type: "track",
            targetMbid: "target-pending-persistence-failed",
            artistMbid: null,
            metadata: {
                downloadType: "pending-track-retry",
                playlistId: "pl-1",
                pendingTrackId: "pt-1",
            },
        });
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-pending-persistence-failed",
            metadata: {},
        });
        getSystemSettings.mockResolvedValueOnce({
            musicPath: "/music",
            soulseekUsername: "user",
            soulseekPassword: "pass",
        });
        soulseekService.searchTrack.mockResolvedValueOnce({
            found: true,
            allMatches: [{ id: "m1" }],
        });
        soulseekService.downloadBestMatch.mockRejectedValueOnce(
            new Error("download unavailable"),
        );
        const persistenceError = new Error("database unavailable");
        prisma.downloadJob.updateMany.mockRejectedValueOnce(persistenceError);
        const req = {
            user: { id: "u1" },
            params: { id: "job-pending-persistence-failed" },
        } as any;
        const res = createRes();

        await retryDownload(req, res);
        await flushAsyncWork();

        expect(res.body).toEqual({
            success: true,
            newJobId: "job-new-pending-persistence-failed",
        });
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Failed to persist retry outcome",
            { jobId: "job-new-pending-persistence-failed" },
        );
    });

    it("validates spotify_import retries and generic retry MBIDs", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-spotify-1",
            userId: "u1",
            subject: "Artist - Album",
            type: "album",
            targetMbid: "mbid-1",
            artistMbid: "artist-mbid",
            metadata: { downloadType: "spotify_import" },
        });
        const badSpotifyReq = {
            user: { id: "u1" },
            params: { id: "job-spotify-1" },
        } as any;
        const badSpotifyRes = createRes();
        await retryDownload(badSpotifyReq, badSpotifyRes);
        expect(badSpotifyRes.statusCode).toBe(400);

        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-spotify-2",
            userId: "u1",
            subject: "Artist - Album",
            type: "album",
            targetMbid: "mbid-2",
            artistMbid: "artist-mbid",
            metadata: {
                downloadType: "spotify_import",
                artistName: "Artist",
                albumTitle: "Album",
            },
        });
        getSystemSettings.mockResolvedValueOnce({ musicPath: null });
        const noPathSpotifyReq = {
            user: { id: "u1" },
            params: { id: "job-spotify-2" },
        } as any;
        const noPathSpotifyRes = createRes();
        await retryDownload(noPathSpotifyReq, noPathSpotifyRes);
        expect(noPathSpotifyRes.statusCode).toBe(200);
        expect(noPathSpotifyRes.body).toEqual({
            success: false,
            newJobId: "job-new",
            error: "Music path not configured",
        });

        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-generic-no-mbid",
            userId: "u1",
            subject: "Artist - Album",
            type: "album",
            targetMbid: null,
            artistMbid: "artist-mbid",
            metadata: {},
        });
        const noMbidReq = {
            user: { id: "u1" },
            params: { id: "job-generic-no-mbid" },
        } as any;
        const noMbidRes = createRes();
        await retryDownload(noMbidReq, noMbidRes);
        expect(noMbidRes.statusCode).toBe(400);
        expect(noMbidRes.body.error).toBe("Cannot retry: missing album MBID");
    });

    it("preserves a dashed album title when retrying a generic album download", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-generic-dashed-album",
            userId: "u1",
            subject: "Artist - Album - Deluxe Edition",
            type: "album",
            targetMbid: "mbid-dashed-album",
            artistMbid: "artist-mbid",
            metadata: {},
        });
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-dashed-album",
            metadata: {},
        });
        const req = {
            user: { id: "u1" },
            params: { id: "job-generic-dashed-album" },
        } as any;
        const res = createRes();

        await retryDownload(req, res);

        expect(res.body).toEqual({
            success: true,
            newJobId: "job-new-dashed-album",
            error: null,
        });
        expect(enqueueAlbumDownload).toHaveBeenCalledWith({
            jobId: "job-new-dashed-album",
            type: "album",
            mbid: "mbid-dashed-album",
            subject: "Artist - Album - Deluxe Edition",
            artistName: "Artist",
            artistMbid: "artist-mbid",
            albumTitle: "Album - Deluxe Edition",
        });
    });

    it("keeps the import identity and drops stale provider references on a Spotify retry", async () => {
        const metadata = {
            downloadType: "spotify_import",
            spotifyImportJobId: "import-1",
            artistName: "Artist",
            albumTitle: "Album",
        };
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "failed",
            targetMbid: "target",
            metadata: {
                ...metadata,
                youtubeAlbumJobId: "old",
                currentSource: "youtube",
            },
        });
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
            successful: 0,
            files: [],
        });
        await retryDownload(
            { user: { id: "u1" }, params: { id: "failed" } } as any,
            createRes(),
        );
        await flushAsyncWork();
        expect(
            prisma.downloadJob.create.mock.calls[0][0].data.metadata,
        ).toEqual({
            ...metadata,
            retryAttempt: true,
            currentSource: "soulseek",
        });
        const fallback = prisma.downloadJob.updateMany.mock.calls.find(
            ([args]) => args.data.status === "pending",
        )?.[0];
        expect(fallback?.data.metadata).toMatchObject({
            queuedVia: "album-download-queue",
        });
        expect(fallback?.data.metadata).not.toHaveProperty("currentSource");
    });

    it("completes a Spotify retry and requests the scan", async () => {
        prepareImportJob("spotify-success", "mbid-spotify-success");
        getSystemSettings.mockResolvedValueOnce({
            musicPath: "/music",
            soulseekConcurrentDownloads: 3,
        });
        soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
            successful: 1,
            files: ["/music/Artist/Album/track.flac"],
        });

        const successReq = {
            user: { id: "u1" },
            params: { id: "job-spotify-success" },
        };
        const successRes = createRes();
        await retryDownload(successReq, successRes);
        await flushAsyncWork();
        expect(successRes.statusCode).toBe(200);
        expect(successRes.body).toEqual({
            success: true,
            newJobId: "job-new-spotify-success",
        });
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-spotify-success",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "completed",
                    metadata: expect.objectContaining({
                        source: "soulseek",
                        tracksDownloaded: 1,
                    }),
                }),
            }),
        );
        expect(requestCoalescedLibraryScan).toHaveBeenCalledWith(
            "u1",
            "retry-spotify-import",
        );
    });

    it("keeps an incomplete Spotify retry out of the fallback queue", async () => {
        prepareImportJob("busy", "mbid-busy");
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
            successful: 0,
            files: [],
            incompleteSearch: true,
            errors: ["private peer information"],
        });
        await retryDownload(
            { user: { id: "u1" }, params: { id: "job-busy" } },
            createRes(),
        );
        await flushAsyncWork();
        expect(enqueueAlbumDownload).not.toHaveBeenCalled();
        expect(requestCoalescedLibraryScan).not.toHaveBeenCalled();
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "job-new-busy",
                status: "processing",
            }),
            data: {
                status: "failed",
                error: "Soulseek search could not finish. Try again later.",
                completedAt: expect.any(Date),
            },
        });
    });

    it("hands off a missed Spotify retry to the queue", async () => {
        prepareImportJob("spotify-lidarr-fail", "mbid-spotify-lidarr-fail");
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
            successful: 0,
            files: [],
        });
        const lidarrFailReq = {
            user: { id: "u1" },
            params: { id: "job-spotify-lidarr-fail" },
        };
        const lidarrFailRes = createRes();
        await retryDownload(lidarrFailReq, lidarrFailRes);
        await flushAsyncWork();
        expect(lidarrFailRes.statusCode).toBe(200);
        expect(enqueueAlbumDownload).toHaveBeenCalledWith({
            jobId: "job-new-spotify-lidarr-fail",
            type: "album",
            mbid: "mbid-spotify-lidarr-fail",
            subject: "Artist - Album",
            artistName: "Artist",
            albumTitle: "Album",
        });
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-spotify-lidarr-fail",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "pending",
                    cleared: false,
                    metadata: expect.objectContaining({
                        queuedVia: "album-download-queue",
                        statusText: "Queued",
                    }),
                }),
            }),
        );
        expect(simpleDownloadManager.startDownload).not.toHaveBeenCalled();
    });

    it("fails an empty Spotify retry without a fallback target", async () => {
        prepareImportJob("spotify-no-mbid", "retry_123");
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        soulseekService.searchAndDownloadBatch.mockResolvedValueOnce({
            successful: 0,
            files: [],
        });

        const noMbidFallbackReq = {
            user: { id: "u1" },
            params: { id: "job-spotify-no-mbid" },
        };
        const noMbidFallbackRes = createRes();
        await retryDownload(noMbidFallbackReq, noMbidFallbackRes);
        await flushAsyncWork();
        expect(noMbidFallbackRes.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-spotify-no-mbid",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "No tracks found on Soulseek, no MBID for Lidarr fallback",
                }),
            }),
        );
    });

    it("sanitizes a rejected Spotify download", async () => {
        prepareImportJob("spotify-catch", "mbid-spotify-catch");
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        const spotifyRawError =
            "ECONNREFUSED soulseek-internal token=spotify-secret";
        soulseekService.searchAndDownloadBatch.mockRejectedValueOnce(
            new Error(spotifyRawError),
        );

        const catchReq = {
            user: { id: "u1" },
            params: { id: "job-spotify-catch" },
        };
        const catchRes = createRes();
        await retryDownload(catchReq, catchRes);
        await flushAsyncWork();
        expect(catchRes.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-spotify-catch",
                    status: "processing",
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "Soulseek error",
                }),
            }),
        );
        expect(
            JSON.stringify(prisma.downloadJob.updateMany.mock.calls),
        ).not.toContain(spotifyRawError);
    });

    it("attributes spotify_import fallback admission rejection to the queue", async () => {
        prepareSpotifyImportFallback("spotify-dispatch-failed");
        const enqueueError = new Error("queue unavailable");
        enqueueAlbumDownload.mockRejectedValueOnce(enqueueError);
        const req = {
            user: { id: "u1" },
            params: { id: "job-spotify-dispatch-failed" },
        } as any;
        const res = createRes();

        const unhandledRejections = await captureUnhandledRejections(
            async () => {
                await retryDownload(req, res);
            },
        );

        expect(res.statusCode).toBe(200);
        expect(prisma.downloadJob.updateMany).not.toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-new-spotify-dispatch-failed",
                    status: "processing",
                }),
                data: expect.objectContaining({ status: "failed" }),
            }),
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Album download enqueue failed",
            { jobId: "job-new-spotify-dispatch-failed" },
        );
        expect(unhandledRejections).toEqual([]);
    });

    it("logs when spotify_import failure persistence rejects", async () => {
        prisma.downloadJob.findFirst.mockResolvedValueOnce({
            id: "job-spotify-persistence-failed",
            userId: "u1",
            subject: "Artist - Album",
            type: "album",
            targetMbid: "mbid-spotify-persistence-failed",
            artistMbid: "artist-mbid",
            metadata: {
                downloadType: "spotify_import",
                artistName: "Artist",
                albumTitle: "Album",
            },
        });
        prisma.downloadJob.create.mockResolvedValueOnce({
            id: "job-new-spotify-persistence-failed",
            metadata: {},
        });
        getSystemSettings.mockResolvedValueOnce({ musicPath: "/music" });
        soulseekService.searchAndDownloadBatch.mockRejectedValueOnce(
            new Error("soulseek unavailable"),
        );
        const persistenceError = new Error("database unavailable");
        prisma.downloadJob.updateMany.mockRejectedValueOnce(persistenceError);
        const req = {
            user: { id: "u1" },
            params: { id: "job-spotify-persistence-failed" },
        } as any;
        const res = createRes();

        await retryDownload(req, res);
        await flushAsyncWork();

        expect(res.body).toEqual({
            success: true,
            newJobId: "job-new-spotify-persistence-failed",
        });
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Failed to persist retry outcome",
            { jobId: "job-new-spotify-persistence-failed" },
        );
    });

    it("returns 500 when retry handler throws unexpectedly", async () => {
        prisma.downloadJob.findFirst.mockRejectedValueOnce(
            new Error("db exploded"),
        );
        const req = { user: { id: "u1" }, params: { id: "job-any" } } as any;
        const res = createRes();
        await retryDownload(req, res);
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to retry download" });
    });
});
