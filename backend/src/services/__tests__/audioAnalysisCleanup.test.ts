describe("audioAnalysisCleanupService", () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.resetModules();
        jest.clearAllMocks();
    });

    function loadAudioCleanupService() {
        const logger = {
            child: jest.fn().mockReturnThis(),
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        };
        const prisma = {
            track: {
                findMany: jest.fn(),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                count: jest.fn(),
            },
            $transaction: jest.fn(),
            $queryRaw: jest.fn(),
        };
        prisma.$transaction.mockImplementation((run) => run(prisma));
        const enrichmentFailureService = {
            recordFailure: jest.fn(),
        };

        jest.doMock("../../utils/logger", () => ({
            logger,
        }));
        jest.doMock("../../utils/db", () => ({
            prisma,
        }));
        jest.doMock("../enrichmentFailureService", () => ({
            enrichmentFailureService,
        }));
        jest.doMock("../embeddingSpaces", () => ({
            getActiveSpace: jest.fn(async () => ({ id: "space-active" })),
        }));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const module = require("../audioAnalysisCleanup");

        return {
            service: module.audioAnalysisCleanupService as {
                cleanupStaleProcessing: () => Promise<{
                    reset: number;
                    permanentlyFailed: number;
                    recovered: number;
                }>;
                isCircuitOpen: () => boolean;
                recordSuccess: () => void;
                getStats: () => Promise<{
                    pending: number;
                    processing: number;
                    completed: number;
                    failed: number;
                    circuitOpen: boolean;
                    circuitState: string;
                    failureCount: number;
                }>;
            },
            prisma,
            enrichmentFailureService,
            logger,
        };
    }

    function staleTrack(overrides: Record<string, unknown> = {}) {
        return {
            id: "track-1",
            title: "Test Track",
            filePath: "/music/test.mp3",
            analysisRetryCount: 0,
            analysisStartedAt: new Date(0),
            updatedAt: new Date(1),
            album: {
                artist: {
                    name: "Test Artist",
                },
            },
            ...overrides,
        };
    }

    it("returns zeros when no stale tracks are found", async () => {
        const { service, prisma } = loadAudioCleanupService();
        prisma.track.findMany.mockResolvedValueOnce([]);

        const result = await service.cleanupStaleProcessing();

        expect(prisma.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                take: 100,
                orderBy: [{ analysisStartedAt: "asc" }, { id: "asc" }],
                where: expect.objectContaining({
                    analysisStatus: "processing",
                    origin: "LOCAL",
                    removedAt: null,
                }),
            }),
        );
        expect(result).toEqual({
            reset: 0,
            permanentlyFailed: 0,
            recovered: 0,
        });
    });

    it("resets stale tracks for retry when under max retry threshold", async () => {
        const { service, prisma } = loadAudioCleanupService();
        prisma.track.findMany.mockResolvedValueOnce([staleTrack()]);

        const result = await service.cleanupStaleProcessing();

        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.track.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "track-1",
                analysisStatus: "processing",
                analysisStartedAt: new Date(0),
                updatedAt: new Date(1),
            }),
            data: {
                analysisStatus: "pending",
                analysisStartedAt: null,
                analysisRetryCount: 1,
                analysisError: "Reset after stale processing (attempt 1/3)",
            },
        });
        expect(result).toEqual({
            reset: 1,
            permanentlyFailed: 0,
            recovered: 0,
        });
    });

    it("marks tracks permanently failed at max retries and records enrichment failure", async () => {
        const { service, prisma, enrichmentFailureService } =
            loadAudioCleanupService();
        prisma.track.findMany.mockResolvedValueOnce([
            staleTrack({ analysisRetryCount: 2 }),
        ]);
        enrichmentFailureService.recordFailure.mockResolvedValue({});

        const result = await service.cleanupStaleProcessing();

        expect(prisma.track.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "track-1",
                analysisStatus: "processing",
                analysisStartedAt: new Date(0),
                updatedAt: new Date(1),
            }),
            data: {
                analysisStatus: "failed",
                analysisError: "Exceeded 3 retry attempts (stale processing)",
                analysisRetryCount: 3,
                analysisStartedAt: null,
            },
        });
        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            {
                entityType: "audio",
                entityId: "track-1",
                entityName: "Test Artist - Test Track",
                errorMessage:
                    "Analysis timed out 3 times - track may be corrupted or unsupported",
                errorCode: "MAX_RETRIES_EXCEEDED",
                metadata: {
                    filePath: "/music/test.mp3",
                    retryCount: 3,
                },
            },
            prisma,
        );
        expect(result).toEqual({
            reset: 0,
            permanentlyFailed: 1,
            recovered: 0,
        });
    });

    it("ignores lost claims without recording failures or tripping the breaker", async () => {
        const { service, prisma, enrichmentFailureService } =
            loadAudioCleanupService();
        prisma.track.findMany.mockResolvedValueOnce([
            staleTrack(),
            staleTrack({ id: "second", analysisRetryCount: 2 }),
        ]);
        prisma.track.updateMany.mockResolvedValue({ count: 0 });
        prisma.track.count.mockResolvedValue(0);
        expect(await service.cleanupStaleProcessing()).toEqual({
            reset: 0,
            permanentlyFailed: 0,
            recovered: 0,
        });
        expect(enrichmentFailureService.recordFailure).not.toHaveBeenCalled();
        expect((await service.getStats()).failureCount).toBe(0);
    });

    it("opens circuit breaker after repeated cleanup failures and transitions through half-open recovery", async () => {
        jest.useFakeTimers().setSystemTime(
            new Date("2026-02-17T00:00:00.000Z"),
        );
        const { service, prisma } = loadAudioCleanupService();

        prisma.track.findMany.mockResolvedValue([staleTrack()]);
        prisma.track.count.mockResolvedValue(0);

        for (let i = 0; i < 30; i++) {
            await service.cleanupStaleProcessing();
        }

        let stats = await service.getStats();
        expect(stats.circuitState).toBe("open");
        expect(stats.failureCount).toBe(30);
        expect(service.isCircuitOpen()).toBe(true);

        jest.setSystemTime(new Date("2026-02-17T00:06:00.000Z"));
        expect(service.isCircuitOpen()).toBe(false);

        service.recordSuccess();
        stats = await service.getStats();
        expect(stats.circuitState).toBe("closed");
        expect(stats.failureCount).toBe(0);
    });
});
