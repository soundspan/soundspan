describe("queueCleaner", () => {
    const originalEnv = process.env;

    afterEach(() => {
        jest.useRealTimers();
        process.env = originalEnv;
        jest.resetModules();
        jest.clearAllMocks();
    });

    function loadQueueCleaner() {
        process.env = { ...originalEnv };

        class PrismaClientKnownRequestError extends Error {
            code: string;
            constructor(message: string, code: string) {
                super(message);
                this.code = code;
            }
        }
        class PrismaClientRustPanicError extends Error {}
        class PrismaClientUnknownRequestError extends Error {}

        const Prisma = {
            PrismaClientKnownRequestError,
            PrismaClientRustPanicError,
            PrismaClientUnknownRequestError,
        };

        const prisma = {
            $connect: jest.fn(async () => undefined),
            downloadJob: {
                findMany: jest.fn(),
                findUnique: jest.fn(async () => ({ metadata: {} })),
                updateMany: jest.fn(async () => ({ count: 1 })),
                updateManyAndReturn: jest.fn(),
                count: jest.fn(async () => 0),
            },
            album: {
                findMany: jest.fn(),
            },
        };

        const logger = {
            debug: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            child: jest.fn(),
        };
        logger.child.mockReturnValue(logger);
        const getSystemSettings = jest.fn(async () => null);
        const cleanStuckDownloads = jest.fn(async () => ({
            removed: 0,
            items: [],
        }));
        const getRecentCompletedDownloads = jest.fn(async () => []);
        const requestCoalescedLibraryScan = jest.fn(async () => undefined);
        const simpleDownloadManager = {
            markStaleJobsAsFailed: jest.fn(async () => 0),
            reconcileWithLidarr: jest.fn(async () => ({ reconciled: 0 })),
            syncWithLidarrQueue: jest.fn(async () => ({ cancelled: 0 })),
        };
        const discoverWeeklyService = {
            checkStuckBatches: jest.fn(async () => 0),
            checkBatchCompletion: jest.fn(async () => undefined),
        };
        const matchAlbum = jest.fn(() => false);
        const yieldToEventLoop = jest.fn(async () => undefined);

        jest.doMock("../../utils/db", () => ({ prisma }));
        jest.doMock("../../utils/logger", () => ({ logger }));
        jest.doMock("../../utils/systemSettings", () => ({
            getSystemSettings,
        }));
        jest.doMock("../../services/lidarr", () => ({
            cleanStuckDownloads,
            getRecentCompletedDownloads,
        }));
        jest.doMock("../../services/coalescedLibraryScan", () => ({
            requestCoalescedLibraryScan,
        }));
        jest.doMock("../../services/simpleDownloadManager", () => ({
            simpleDownloadManager,
        }));
        jest.doMock("../../services/discoverWeekly", () => ({
            discoverWeeklyService,
        }));
        jest.doMock("../../utils/fuzzyMatch", () => ({ matchAlbum }));
        jest.doMock("../../utils/async", () => ({ yieldToEventLoop }));
        jest.doMock("@prisma/client", () => ({ Prisma }));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { queueCleaner } = require("../queueCleaner");

        return {
            queueCleaner,
            cleanStuckDownloads,
            getRecentCompletedDownloads,
            prisma,
            requestCoalescedLibraryScan,
            simpleDownloadManager,
            discoverWeeklyService,
            getSystemSettings,
            logger,
            matchAlbum,
            Prisma,
            yieldToEventLoop,
        };
    }

    it("uses only the verified album when history has no download ID", async () => {
        const rig = loadQueueCleaner();
        const { queueCleaner, prisma } = rig;
        (rig.getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (rig.getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            { album: { foreignAlbumId: "rg" } },
        ]);
        prisma.downloadJob.findMany.mockResolvedValue([]);
        await queueCleaner.start();
        queueCleaner.stop();
        expect(prisma.downloadJob.findMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: {
                    status: { in: ["pending", "processing"] },
                    OR: [{ targetMbid: "rg" }],
                },
            }),
        );
    });

    it("returns zero reconciliation when no processing jobs exist", async () => {
        const { queueCleaner, prisma } = loadQueueCleaner();
        prisma.downloadJob.findMany.mockResolvedValueOnce([]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 0,
            },
        );
        expect(prisma.downloadJob.findMany).toHaveBeenCalled();
        expect(prisma.downloadJob.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("reconciles matching jobs and runs discovery batch completion", async () => {
        const {
            queueCleaner,
            prisma,
            discoverWeeklyService,
            yieldToEventLoop,
        } = loadQueueCleaner();

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            {
                id: "job-1",
                status: "processing",
                metadata: { artistName: "Artist A", albumTitle: "Album X" },
                discoveryBatchId: "batch-1",
            },
            {
                id: "job-2",
                status: "pending",
                metadata: { artistName: "Artist B", albumTitle: "Album Y" },
                discoveryBatchId: null,
            },
        ]);
        prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "alb-1",
                title: "Album X",
                artist: { name: "Artist A" },
            },
            {
                id: "alb-2",
                title: "Album Y",
                artist: { name: "Artist B" },
            },
        ]);
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "job-1", discoveryBatchId: "batch-1" },
            { id: "job-2", discoveryBatchId: null },
        ]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 2,
            },
        );

        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledWith({
            select: { id: true, discoveryBatchId: true },
            where: {
                status: { in: ["pending", "processing"] },
                OR: expect.any(Array),
                id: { in: ["job-1", "job-2"] },
            },
            data: {
                status: "completed",
                completedAt: expect.any(Date),
                error: null,
            },
        });
        expect(discoverWeeklyService.checkBatchCompletion).toHaveBeenCalledWith(
            "batch-1",
        );
        expect(yieldToEventLoop).toHaveBeenCalledTimes(1);
    });

    it("skips discovery and scan side effects after a lost completion race", async () => {
        const rig = loadQueueCleaner();
        const {
            queueCleaner,
            prisma,
            discoverWeeklyService,
            requestCoalescedLibraryScan,
        } = rig;
        (rig.getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (rig.getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            { downloadId: "dl", album: { foreignAlbumId: "album-id" } },
        ]);
        prisma.downloadJob.findMany.mockResolvedValue([
            {
                id: "cancelled",
                metadata: { artistName: "A", albumTitle: "B" },
                discoveryBatchId: null,
            },
            {
                id: "cancelled-2",
                metadata: { artistName: "A", albumTitle: "B" },
                discoveryBatchId: "batch",
            },
        ]);
        prisma.album.findMany.mockResolvedValue([
            { title: "B", artist: { name: "A" } },
        ]);
        prisma.downloadJob.updateManyAndReturn.mockResolvedValue([]);
        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            { reconciled: 0 },
        );
        await queueCleaner.start();
        queueCleaner.stop();
        expect(requestCoalescedLibraryScan).not.toHaveBeenCalled();
        expect(
            discoverWeeklyService.checkBatchCompletion,
        ).not.toHaveBeenCalled();
        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledTimes(3);
    });

    it("retries transient failures during orphan lookup and completion", async () => {
        jest.useFakeTimers();
        const rig = loadQueueCleaner();
        const { queueCleaner, prisma, Prisma, requestCoalescedLibraryScan } =
            rig;
        (rig.getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (rig.getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            { downloadId: "dl", album: { foreignAlbumId: "album-id" } },
        ]);
        const jobs = [{ id: "orphan", discoveryBatchId: null }];
        prisma.downloadJob.findMany
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(
                new Prisma.PrismaClientKnownRequestError("temporary", "P2037"),
            )
            .mockResolvedValueOnce(jobs);
        prisma.downloadJob.updateManyAndReturn
            .mockRejectedValueOnce(new Error("Connection reset"))
            .mockResolvedValueOnce(jobs);
        const pass = queueCleaner.start();
        await jest.advanceTimersByTimeAsync(1000);
        await pass;
        queueCleaner.stop();
        expect(prisma.$connect).toHaveBeenCalledTimes(2);
        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledTimes(2);
        expect(requestCoalescedLibraryScan).toHaveBeenCalledTimes(1);
    });

    it("recovers only its own committed completions after a lost response", async () => {
        jest.useFakeTimers();
        const rig = loadQueueCleaner();
        const {
            queueCleaner,
            prisma,
            discoverWeeklyService,
            requestCoalescedLibraryScan,
        } = rig;
        (rig.getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (rig.getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            { downloadId: "dl", album: { foreignAlbumId: "rg" } },
        ]);
        const matches = [
            { id: "library", discoveryBatchId: null },
            { id: "batch", discoveryBatchId: "b" },
        ];
        const jobs = [
            ...matches,
            { id: "cancelled", discoveryBatchId: "other" },
        ];
        prisma.downloadJob.findMany
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce(jobs)
            .mockResolvedValueOnce(matches);
        prisma.downloadJob.updateManyAndReturn
            .mockRejectedValueOnce(new Error("Connection reset after commit"))
            .mockResolvedValueOnce([]);
        const result = queueCleaner.start();
        await jest.advanceTimersByTimeAsync(500);
        await result;
        queueCleaner.stop();
        const first = prisma.downloadJob.updateManyAndReturn.mock.calls[0][0];
        expect(prisma.downloadJob.updateManyAndReturn.mock.calls[1][0]).toEqual(
            first,
        );
        expect(prisma.downloadJob.findMany).toHaveBeenLastCalledWith({
            where: {
                id: first.where.id,
                status: "completed",
                completedAt: first.data.completedAt,
            },
            select: { id: true, discoveryBatchId: true },
        });
        expect(discoverWeeklyService.checkBatchCompletion.mock.calls).toEqual([
            ["b"],
        ]);
        expect(requestCoalescedLibraryScan).toHaveBeenCalledTimes(1);
    });

    it("starts and then stops when Lidarr settings are missing", async () => {
        const { queueCleaner, getSystemSettings, logger } = loadQueueCleaner();

        await queueCleaner.start();
        const status = queueCleaner.getStatus();

        expect(getSystemSettings).toHaveBeenCalled();
        expect(status.isRunning).toBe(false);
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining(
                "Lidarr not configured, stopping queue cleaner",
            ),
        );
    });

    it("no-ops cleanup loop when cleaner is not running", async () => {
        const { queueCleaner, getSystemSettings } = loadQueueCleaner();

        await (queueCleaner as any).runCleanup();
        expect(getSystemSettings).not.toHaveBeenCalled();
    });

    it("does not start a duplicate loop when already running", async () => {
        const { queueCleaner, logger } = loadQueueCleaner();
        (queueCleaner as any).isRunning = true;

        await queueCleaner.start();

        expect(logger.debug).toHaveBeenCalledWith(
            " Queue cleaner already running",
        );
    });

    it("retries transient prisma failures during reconciliation and reconnects", async () => {
        jest.useFakeTimers();
        const { queueCleaner, prisma, logger } = loadQueueCleaner();

        prisma.downloadJob.findMany
            .mockRejectedValueOnce(
                new Error("Response from the Engine was empty"),
            )
            .mockResolvedValueOnce([]);

        const resultPromise = queueCleaner.reconcileWithLocalLibrary();
        await jest.advanceTimersByTimeAsync(400);

        await expect(resultPromise).resolves.toEqual({ reconciled: 0 });
        expect(prisma.$connect).toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "reconcileWithLocalLibrary.downloadJob.findMany.processing failed",
            ),
            { code: "transient" },
        );
    });

    it("continues retry flow when prisma reconnect attempt fails once", async () => {
        jest.useFakeTimers();
        const { queueCleaner, prisma } = loadQueueCleaner();

        prisma.downloadJob.findMany
            .mockRejectedValueOnce(new Error("Connection reset by peer"))
            .mockResolvedValueOnce([]);
        prisma.$connect.mockRejectedValueOnce(new Error("connect failed"));

        const resultPromise = queueCleaner.reconcileWithLocalLibrary();
        await jest.advanceTimersByTimeAsync(400);

        await expect(resultPromise).resolves.toEqual({ reconciled: 0 });
        expect(prisma.$connect).toHaveBeenCalledTimes(1);
    });

    it("reconciles orphaned completed downloads and triggers scan for non-discovery jobs", async () => {
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            getRecentCompletedDownloads,
            requestCoalescedLibraryScan,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            {
                downloadId: "download-1",
                album: { foreignAlbumId: "mbid-1", title: "Album X" },
                artist: { name: "Artist A" },
            },
        ]);

        prisma.downloadJob.findMany
            .mockResolvedValueOnce([]) // reconcileWithLocalLibrary processing jobs
            .mockResolvedValueOnce([
                { id: "job-1", userId: "user-1", discoveryBatchId: null },
            ]); // orphaned jobs
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "job-1", discoveryBatchId: null },
        ]);
        prisma.downloadJob.count.mockResolvedValueOnce(0);

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledWith({
            select: { id: true, discoveryBatchId: true },
            where: {
                status: { in: ["pending", "processing"] },
                OR: expect.any(Array),
                id: { in: ["job-1"] },
            },
            data: {
                status: "completed",
                completedAt: expect.any(Date),
                error: null,
            },
        });
        expect(requestCoalescedLibraryScan).toHaveBeenCalledWith(
            null,
            "queue-cleaner-recovery",
        );

        queueCleaner.stop();
    });

    it("runs stale/reconcile/sync/stuck checks and logs skipped incomplete records", async () => {
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            getRecentCompletedDownloads,
            simpleDownloadManager,
            discoverWeeklyService,
            logger,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (
            simpleDownloadManager.markStaleJobsAsFailed as jest.Mock
        ).mockResolvedValue(1);
        (
            simpleDownloadManager.reconcileWithLidarr as jest.Mock
        ).mockResolvedValue({
            reconciled: 2,
        });
        (
            simpleDownloadManager.syncWithLidarrQueue as jest.Mock
        ).mockResolvedValue({
            cancelled: 3,
        });
        (
            discoverWeeklyService.checkStuckBatches as jest.Mock
        ).mockResolvedValue(1);
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            { downloadId: "d1", album: null, artist: { name: "Artist A" } },
        ]);

        prisma.downloadJob.findMany.mockResolvedValueOnce([]);
        prisma.downloadJob.count.mockResolvedValueOnce(1);

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining("Cleaned up 1 stale download"),
        );
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining("Reconciled 2 job(s) with Lidarr"),
        );
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining("Synced 3 job(s) with Lidarr queue"),
        );
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining(
                "Force-completed 1 stuck discovery batch(es)",
            ),
        );
        expect(logger.debug).toHaveBeenCalledWith(
            "   (Skipped 1 incomplete download records)",
        );

        queueCleaner.stop();
    });

    it("logs local library reconciliation and checks discovery batch completion for recovered jobs", async () => {
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            getRecentCompletedDownloads,
            discoverWeeklyService,
            logger,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            {
                downloadId: "download-2",
                album: { foreignAlbumId: "mbid-2", title: "Album Two" },
                artist: { name: "Artist Two" },
            },
        ]);
        jest.spyOn(queueCleaner, "reconcileWithLocalLibrary").mockResolvedValue(
            {
                reconciled: 1,
            },
        );

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            { id: "job-2", discoveryBatchId: "batch-2" },
        ]);
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "job-2", discoveryBatchId: "batch-2" },
        ]);
        prisma.downloadJob.count.mockResolvedValueOnce(1);

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        expect(logger.debug).toHaveBeenCalledWith(
            "✓ Reconciled 1 job(s) with local library",
        );
        expect(discoverWeeklyService.checkBatchCompletion).toHaveBeenCalledWith(
            "batch-2",
        );
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining(
                "Checking Discovery batch completion: batch-2",
            ),
        );

        queueCleaner.stop();
    });

    it("retries a committed retry-metadata write with the same fixed count", async () => {
        jest.useFakeTimers();
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            cleanStuckDownloads,
            getRecentCompletedDownloads,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (cleanStuckDownloads as jest.Mock).mockResolvedValue({
            removed: 1,
            items: ["Artist A - Album X (2024)"],
        });
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([]);

        prisma.downloadJob.findMany
            .mockResolvedValueOnce([]) // reconcileWithLocalLibrary processing jobs
            .mockResolvedValueOnce([
                {
                    id: "job-1",
                    lidarrRef: "old",
                    updatedAt: new Date(1),
                    metadata: { retryCount: 2 },
                },
            ]); // matching jobs
        prisma.downloadJob.findUnique
            .mockResolvedValueOnce({ metadata: { retryCount: 2 } })
            .mockResolvedValueOnce({ metadata: { retryCount: 3 } });
        prisma.downloadJob.updateMany
            .mockRejectedValueOnce(new Error("Connection reset after commit"))
            .mockResolvedValueOnce({ count: 0 });
        prisma.downloadJob.count.mockResolvedValueOnce(1);

        (queueCleaner as any).isRunning = true;
        const cleanupPromise = (queueCleaner as any).runCleanup();
        await jest.advanceTimersByTimeAsync(400);
        await cleanupPromise;

        expect(prisma.downloadJob.findUnique).not.toHaveBeenCalled();
        expect(prisma.downloadJob.updateMany).toHaveBeenCalledTimes(2);
        const expectedWrite = {
            where: {
                id: "job-1",
                status: "processing",
                lidarrRef: "old",
                updatedAt: new Date(1),
                OR: expect.any(Array),
            },
            data: {
                metadata: {
                    retryCount: 3,
                    lastError:
                        "Import failed - searching for alternative release",
                },
            },
        };
        const updateMock = prisma.downloadJob.updateMany as jest.Mock;
        expect(updateMock.mock.calls[0]?.[0]).toEqual(expectedWrite);
        expect(updateMock.mock.calls[1]?.[0]).toEqual(expectedWrite);

        queueCleaner.stop();
    });

    it("stops cleaner after max consecutive empty checks", async () => {
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            getRecentCompletedDownloads,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([]);

        prisma.downloadJob.findMany.mockResolvedValueOnce([]);
        prisma.downloadJob.count.mockResolvedValueOnce(0);

        (queueCleaner as any).isRunning = true;
        (queueCleaner as any).emptyQueueChecks = 2;

        await (queueCleaner as any).runCleanup();

        expect(queueCleaner.getStatus().isRunning).toBe(false);
    });

    it("reports next check interval while running", async () => {
        const { queueCleaner } = loadQueueCleaner();
        (queueCleaner as any).isRunning = true;

        expect(queueCleaner.getStatus()).toEqual(
            expect.objectContaining({
                isRunning: true,
                nextCheckIn: "30s",
            }),
        );
    });

    it("reschedules next cycle when cleanup throws", async () => {
        const { queueCleaner, getSystemSettings, logger } = loadQueueCleaner();
        (getSystemSettings as jest.Mock).mockRejectedValue(new Error("boom"));

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        expect(logger.error).toHaveBeenCalledWith(
            " Queue cleanup error:",
            expect.any(Error),
        );
        expect((queueCleaner as any).timeoutId).toBeDefined();

        queueCleaner.stop();
    });

    it("executes the scheduled next-cycle callback after a successful run", async () => {
        jest.useFakeTimers();
        const { queueCleaner, getSystemSettings, prisma } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        prisma.downloadJob.findMany.mockResolvedValue([]);
        prisma.downloadJob.count.mockResolvedValue(1);

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        await jest.advanceTimersByTimeAsync(30_000);
        expect(
            (getSystemSettings as jest.Mock).mock.calls.length,
        ).toBeGreaterThan(1);

        queueCleaner.stop();
    });

    it("executes the scheduled retry callback after an error cycle", async () => {
        jest.useFakeTimers();
        const { queueCleaner, getSystemSettings } = loadQueueCleaner();

        (getSystemSettings as jest.Mock)
            .mockRejectedValueOnce(new Error("first cycle fails"))
            .mockResolvedValueOnce({
                lidarrUrl: "http://lidarr",
                lidarrApiKey: "key",
            });

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        await jest.advanceTimersByTimeAsync(30_000);
        expect(
            (getSystemSettings as jest.Mock).mock.calls.length,
        ).toBeGreaterThan(1);

        queueCleaner.stop();
    });

    it("uses fuzzy match fallback during local reconciliation", async () => {
        const { queueCleaner, prisma, matchAlbum } = loadQueueCleaner();

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            {
                id: "job-1",
                status: "processing",
                metadata: {
                    artistName: "Unknown Artist",
                    albumTitle: "Rare Cut",
                },
                discoveryBatchId: null,
            },
        ]);
        prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "alb-1",
                title: "Completely Different",
                artist: { name: "Different Name" },
            },
        ]);
        matchAlbum.mockReturnValueOnce(true);
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "job-1", discoveryBatchId: null },
        ]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 1,
            },
        );
        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledWith({
            select: { id: true, discoveryBatchId: true },
            where: {
                status: { in: ["pending", "processing"] },
                OR: expect.any(Array),
                id: { in: ["job-1"] },
            },
            data: {
                status: "completed",
                completedAt: expect.any(Date),
                error: null,
            },
        });
    });

    it("uses contains matching strategy before fuzzy fallback", async () => {
        const { queueCleaner, prisma, matchAlbum } = loadQueueCleaner();

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            {
                id: "job-contains-1",
                status: "processing",
                metadata: {
                    artistName: "Artist",
                    albumTitle: "Album",
                },
                discoveryBatchId: null,
            },
        ]);
        prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "alb-contains-1",
                title: "Album Deluxe Edition",
                artist: { name: "Artist Featuring Guest" },
            },
        ]);
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "job-1", discoveryBatchId: null },
        ]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 1,
            },
        );
        expect(matchAlbum).not.toHaveBeenCalled();
    });

    it("supports reverse contains matching when local album title is shorter", async () => {
        const { queueCleaner, prisma, matchAlbum } = loadQueueCleaner();

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            {
                id: "job-contains-reverse-1",
                status: "processing",
                metadata: {
                    artistName: "Artist Name",
                    albumTitle: "Album Name Deluxe Edition",
                },
                discoveryBatchId: null,
            },
        ]);
        prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "alb-contains-reverse-1",
                title: "Album Name",
                artist: { name: "Artist Name" },
            },
        ]);
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "job-1", discoveryBatchId: null },
        ]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 1,
            },
        );
        expect(matchAlbum).not.toHaveBeenCalled();
    });

    it("skips local reconciliation when jobs lack artist/album metadata", async () => {
        const { queueCleaner, prisma } = loadQueueCleaner();

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            {
                id: "job-invalid",
                status: "processing",
                metadata: {},
                discoveryBatchId: null,
            },
        ]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 0,
            },
        );
        expect(prisma.album.findMany).not.toHaveBeenCalled();
    });

    it("keeps jobs pending when no exact/contains/fuzzy local match is found", async () => {
        const { queueCleaner, prisma, matchAlbum } = loadQueueCleaner();

        prisma.downloadJob.findMany.mockResolvedValueOnce([
            {
                id: "job-unmatched-1",
                status: "processing",
                metadata: {
                    artistName: "Artist Unmatched",
                    albumTitle: "Album Unmatched",
                },
                discoveryBatchId: null,
            },
        ]);
        prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "alb-unmatched-1",
                title: "Totally Different Album",
                artist: { name: "Totally Different Artist" },
            },
        ]);
        matchAlbum.mockReturnValueOnce(false);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 0,
            },
        );
        expect(prisma.downloadJob.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("reuses cached fuzzy matcher import across consecutive local reconciliations", async () => {
        const { queueCleaner, prisma } = loadQueueCleaner();
        const baseJobs = [
            {
                id: "job-cache-1",
                status: "processing",
                metadata: {
                    artistName: "Cache Artist",
                    albumTitle: "Cache Album",
                },
                discoveryBatchId: null,
            },
        ];
        const baseAlbums = [
            {
                id: "alb-cache-1",
                title: "Cache Album",
                artist: { name: "Cache Artist" },
            },
        ];
        prisma.downloadJob.findMany
            .mockResolvedValueOnce(baseJobs)
            .mockResolvedValueOnce(baseJobs);
        prisma.album.findMany
            .mockResolvedValueOnce(baseAlbums)
            .mockResolvedValueOnce(baseAlbums);
        prisma.downloadJob.updateManyAndReturn
            .mockResolvedValueOnce([{ id: "job-1", discoveryBatchId: null }])
            .mockResolvedValueOnce([{ id: "job-1", discoveryBatchId: null }]);

        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 1,
            },
        );
        await expect(queueCleaner.reconcileWithLocalLibrary()).resolves.toEqual(
            {
                reconciled: 1,
            },
        );
    });

    it("skips stuck-download retry metadata updates when title cannot be parsed", async () => {
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            cleanStuckDownloads,
            getRecentCompletedDownloads,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (cleanStuckDownloads as jest.Mock).mockResolvedValue({
            removed: 1,
            items: ["TitleWithoutArtistDelimiter"],
        });
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([]);
        prisma.downloadJob.findMany.mockResolvedValueOnce([]);
        prisma.downloadJob.count.mockResolvedValueOnce(1);

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        expect(prisma.downloadJob.updateMany).not.toHaveBeenCalled();
        queueCleaner.stop();
    });

    it("handles orphan recovery with fallback metadata and metadata-less retry jobs", async () => {
        const {
            queueCleaner,
            prisma,
            getSystemSettings,
            cleanStuckDownloads,
            getRecentCompletedDownloads,
        } = loadQueueCleaner();

        (getSystemSettings as jest.Mock).mockResolvedValue({
            lidarrUrl: "http://lidarr",
            lidarrApiKey: "key",
        });
        (cleanStuckDownloads as jest.Mock).mockResolvedValue({
            removed: 1,
            items: ["Artist Z - Album Z"],
        });
        (getRecentCompletedDownloads as jest.Mock).mockResolvedValue([
            {
                downloadId: "download-no-jobs",
                album: { foreignAlbumId: "mbid-no-jobs", title: "Album A" },
                artist: { name: "Artist A" },
            },
            {
                downloadId: "download-fallback",
                album: { foreignAlbumId: "mbid-fallback" },
                artist: undefined,
            },
        ]);

        prisma.downloadJob.findMany
            .mockResolvedValueOnce([]) // reconcileWithLocalLibrary processing jobs
            .mockResolvedValueOnce([{ id: "retry-job-1", metadata: null }]) // cleanStuckDownloads matching jobs
            .mockResolvedValueOnce([]) // orphaned jobs for first completed download
            .mockResolvedValueOnce([
                { id: "orphan-fallback-1", discoveryBatchId: null },
            ]); // orphaned jobs for second completed download
        prisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "orphan-fallback-1", discoveryBatchId: null },
        ]);
        prisma.downloadJob.count.mockResolvedValueOnce(1);

        (queueCleaner as any).isRunning = true;
        await (queueCleaner as any).runCleanup();

        expect(prisma.downloadJob.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "retry-job-1",
                status: "processing",
                OR: expect.any(Array),
            }),
            data: {
                metadata: {
                    retryCount: 1,
                    lastError:
                        "Import failed - searching for alternative release",
                },
            },
        });
        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledWith({
            select: { id: true, discoveryBatchId: true },
            where: {
                status: { in: ["pending", "processing"] },
                OR: expect.any(Array),
                id: { in: ["orphan-fallback-1"] },
            },
            data: {
                status: "completed",
                completedAt: expect.any(Date),
                error: null,
            },
        });

        queueCleaner.stop();
    });

    it("retries known-request prisma errors that are marked retryable", async () => {
        jest.useFakeTimers();
        const { queueCleaner, prisma, Prisma } = loadQueueCleaner();

        prisma.downloadJob.findMany
            .mockRejectedValueOnce(
                new Prisma.PrismaClientKnownRequestError(
                    "db unavailable",
                    "P1001",
                ),
            )
            .mockResolvedValueOnce([]);

        const resultPromise = queueCleaner.reconcileWithLocalLibrary();
        await jest.advanceTimersByTimeAsync(400);

        await expect(resultPromise).resolves.toEqual({ reconciled: 0 });
        expect(prisma.$connect).toHaveBeenCalledTimes(1);
    });

    it("retries rust panic and unknown request prisma errors", async () => {
        jest.useFakeTimers();
        const { queueCleaner, prisma, Prisma } = loadQueueCleaner();

        prisma.downloadJob.findMany
            .mockRejectedValueOnce(
                new Prisma.PrismaClientRustPanicError("panic"),
            )
            .mockRejectedValueOnce(
                new Prisma.PrismaClientUnknownRequestError(
                    "Response from the Engine was empty",
                ),
            )
            .mockResolvedValueOnce([]);

        const resultPromise = queueCleaner.reconcileWithLocalLibrary();
        await jest.advanceTimersByTimeAsync(1200);

        await expect(resultPromise).resolves.toEqual({ reconciled: 0 });
        expect(prisma.$connect).toHaveBeenCalledTimes(2);
    });

    it("does not retry non-retryable known-request prisma errors", async () => {
        const { queueCleaner, prisma, Prisma } = loadQueueCleaner();
        prisma.downloadJob.findMany.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("constraint", "P2003"),
        );

        await expect(queueCleaner.reconcileWithLocalLibrary()).rejects.toThrow(
            "constraint",
        );
        expect(prisma.$connect).not.toHaveBeenCalled();
    });
});
