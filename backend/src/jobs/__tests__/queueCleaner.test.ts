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
        const discoverWeeklyService = {
            checkBatchCompletion: jest.fn(async () => undefined),
        };
        const matchAlbum = jest.fn(() => false);
        const yieldToEventLoop = jest.fn(async () => undefined);

        jest.doMock("../../utils/db", () => ({ prisma }));
        jest.doMock("../../utils/logger", () => ({ logger }));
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
            prisma,
            discoverWeeklyService,
            logger,
            matchAlbum,
            Prisma,
            yieldToEventLoop,
        };
    }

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

    it("skips discovery side effects after a lost completion race", async () => {
        const { queueCleaner, prisma, discoverWeeklyService } =
            loadQueueCleaner();
        prisma.downloadJob.findMany.mockResolvedValue([
            {
                id: "cancelled",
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
        expect(
            discoverWeeklyService.checkBatchCompletion,
        ).not.toHaveBeenCalled();
        expect(prisma.downloadJob.updateManyAndReturn).toHaveBeenCalledTimes(1);
    });

    it("recovers only its own committed completions after a lost response", async () => {
        jest.useFakeTimers();
        const { queueCleaner, prisma, discoverWeeklyService } =
            loadQueueCleaner();
        const metadata = { artistName: "A", albumTitle: "B" };
        const matches = [
            { id: "library", discoveryBatchId: null },
            { id: "batch", discoveryBatchId: "b" },
        ];
        prisma.downloadJob.findMany
            .mockResolvedValueOnce([
                { id: "library", metadata },
                { id: "batch", metadata },
                { id: "cancelled", metadata },
            ])
            .mockResolvedValueOnce(matches);
        prisma.album.findMany.mockResolvedValue([
            { title: "B", artist: { name: "A" } },
        ]);
        prisma.downloadJob.updateManyAndReturn
            .mockRejectedValueOnce(new Error("Connection reset after commit"))
            .mockResolvedValueOnce([]);

        const result = queueCleaner.reconcileWithLocalLibrary();
        await jest.advanceTimersByTimeAsync(500);

        await expect(result).resolves.toEqual({ reconciled: 2 });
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
