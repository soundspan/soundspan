afterEach(() => {
    jest.useRealTimers();
    jest.resetModules();
    jest.clearAllMocks();
});

type EnrichmentOptions = {
    configFeatures?: Partial<{
        audioAnalysis: boolean;
        discovery: boolean;
        autoPlaylists: boolean;
    }>;
};

function databaseFixture() {
    const trackCountMock = jest.fn(async (args?: { where?: any }) => {
        const where = args?.where;
        if (!where) return 10;
        if (
            where.origin === "LOCAL" &&
            where.removedAt === null &&
            Object.keys(where).length === 2
        )
            return 10;
        if (where.AND) return 6;
        if (where.analysisStatus === "completed") return 4;
        if (where.analysisStatus === "pending") return 3;
        if (where.analysisStatus === "processing") return 2;
        if (where.analysisStatus === "failed") return 1;
        if (where.vibeAnalysisStatus === "processing") return 1;
        return 0;
    });

    const prisma = {
        $connect: jest.fn(async () => undefined),
        $disconnect: jest.fn(async () => undefined),
        $executeRaw: jest.fn(async () => undefined),
        $queryRaw: jest.fn(async () => [{ count: BigInt(2) }]),
        $transaction: jest.fn(async (queries: Array<Promise<unknown>>) => {
            return Promise.all(queries);
        }),
        artist: {
            groupBy: jest.fn(async () => [
                { enrichmentStatus: "completed", _count: 3 },
                { enrichmentStatus: "pending", _count: 1 },
            ]),
            updateMany: jest.fn(async () => ({ count: 3 })),
            findMany: jest.fn(async () => []),
        },
        track: {
            count: trackCountMock,
            updateMany: jest.fn(async () => ({ count: 8 })),
            findMany: jest.fn(async () => []),
            update: jest.fn(async () => undefined),
        },
        trackEmbedding: {
            deleteMany: jest.fn(async () => ({ count: 0 })),
        },
        enrichmentFailure: {
            count: jest.fn(async () => 1),
        },
        podcast: {
            count: jest.fn(async () => 0),
            findMany: jest.fn(async () => []),
        },
        user: {
            findMany: jest.fn(async () => []),
        },
    };
    return prisma;
}

function queueClient() {
    const queue = {
        llen: jest.fn(async () => 0),
        mget: jest.fn(async (...keys: string[]) => keys.map(() => null)),
        rpush: jest.fn(async (_queue?: string, _payload?: string) => 1),
        eval: jest.fn(async () => 1),
        scan: jest.fn(async () => ["0", []]),
        keys: jest.fn(async () => []),
        del: jest.fn(async () => 0),
        disconnect: jest.fn(),
    };
    (queue.eval as jest.Mock).mockImplementation(async (...args: string[]) =>
        queue.rpush(args[2], args[6]),
    );
    return queue;
}

function claimClient() {
    return {
        set: jest.fn(
            async (_key: string, _token: string): Promise<"OK" | null> => null,
        ),
        eval: jest.fn(async () => 1),
        disconnect: jest.fn(),
    };
}

function redisFixture() {
    const queueRedisPrimary = queueClient();
    const queueRedisRecovery = queueClient();
    const claimRedisPrimary = claimClient();
    const claimRedisRecovery = claimClient();
    const controlSubscriber = {
        subscribe: jest.fn(async () => undefined),
        on: jest.fn(),
        disconnect: jest.fn(),
    };

    let queueClientCreationCount = 0;
    let claimClientCreationCount = 0;
    const createIORedisClient = jest.fn((clientName: string) => {
        if (clientName === "enrichment-queue") {
            const client =
                queueClientCreationCount === 0
                    ? queueRedisPrimary
                    : queueRedisRecovery;
            queueClientCreationCount += 1;
            return client;
        }

        if (clientName === "worker-scheduler-locks") {
            const client =
                claimClientCreationCount === 0
                    ? claimRedisPrimary
                    : claimRedisRecovery;
            claimClientCreationCount += 1;
            return client;
        }

        if (clientName === "enrichment-control-sub") {
            return controlSubscriber;
        }

        return queueRedisPrimary;
    });
    jest.doMock("../../utils/ioredis", () => ({ createIORedisClient }));
    return {
        createIORedisClient,
        queueRedisPrimary,
        queueRedisRecovery,
        claimRedisPrimary,
        claimRedisRecovery,
        controlSubscriber,
    };
}

function serviceFixtures() {
    const enrichmentStateService = {
        getState: jest.fn(async () => ({ status: "idle" })),
        acknowledgeStop: jest.fn(async () => false),
        clear: jest.fn(async () => undefined),
        initializeState: jest.fn(async () => undefined),
        updateState: jest.fn(async () => undefined),
    };
    const enrichmentFailureService = {
        clearAllFailures: jest.fn(async () => undefined),
        recordFailure: jest.fn(async () => undefined),
        reconcileWithLiveState: jest.fn(async () => ({
            resolved: 0,
            checked: 0,
        })),
    };
    const audioAnalysisCleanupService = {
        cleanupStaleProcessing: jest.fn(async () => ({
            reset: 0,
            permanentlyFailed: 0,
            recovered: 0,
        })),
        recordSuccess: jest.fn(),
        isCircuitOpen: jest.fn(() => false),
    };
    const vibeAnalysisCleanupService = {
        cleanupStaleProcessing: jest.fn(async () => ({ reset: 0 })),
    };
    const lastFmService = {
        verifyReadAccess: jest.fn(async () => true),
        hasReadAccess: jest.fn(async () => true),
        refreshApiKey: jest.fn(async () => undefined),
        getTrackInfo: jest.fn(async () => null),
    };
    const enrichSimilarArtist = jest.fn(async () => undefined);
    const refreshPodcastFeed = jest.fn(async () => ({
        newEpisodesCount: 0,
    }));
    const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    const moodBucketService = {
        backfillAllTracks: jest.fn(async () => ({
            processed: 0,
            assigned: 0,
        })),
    };
    const notificationService = {
        create: jest.fn(async () => undefined),
        notifySystem: jest.fn(async () => undefined),
    };
    jest.doMock("../../services/enrichmentState", () => ({
        enrichmentStateService,
    }));
    jest.doMock("../../services/enrichmentFailureService", () => ({
        enrichmentFailureService,
    }));
    jest.doMock("../../services/audioAnalysisCleanup", () => ({
        audioAnalysisCleanupService,
    }));
    jest.doMock("../../services/rateLimiter", () => ({
        rateLimiter: {},
    }));
    jest.doMock("../../services/vibeAnalysisCleanup", () => ({
        vibeAnalysisCleanupService,
    }));
    jest.doMock("../../utils/systemSettings", () => ({
        getSystemSettings: jest.fn(async () => ({})),
    }));
    const getFeatures = jest.fn(async () => ({ vibeEmbeddings: true }));
    jest.doMock("../../services/featureDetection", () => ({
        featureDetection: {
            getFeatures,
        },
    }));
    jest.doMock("../../services/embeddingSpaces", () => ({
        getActiveSpace: jest.fn(async () => ({ id: "space-active" })),
        getVibeEmbeddingTargetSpaceId: jest.fn(async () => "space-active"),
    }));
    jest.doMock("../../services/moodBucketService", () => ({
        moodBucketService,
    }));
    jest.doMock("../../services/notificationService", () => ({
        notificationService,
    }));
    jest.doMock("../../routes/podcasts", () => ({
        refreshPodcastFeed,
    }));
    return {
        logger,
        enrichmentStateService,
        enrichmentFailureService,
        getFeatures,
        audioAnalysisCleanupService,
        vibeAnalysisCleanupService,
        lastFmService,
        moodBucketService,
        notificationService,
        enrichSimilarArtist,
        refreshPodcastFeed,
    };
}

function setupUnifiedEnrichmentMocks(options?: EnrichmentOptions) {
    const prisma = databaseFixture();
    const redis = redisFixture();
    const services = serviceFixtures();
    const { logger, enrichSimilarArtist, lastFmService } = services;
    const Prisma = {
        ...jest.requireActual("@prisma/client").Prisma,
        PrismaClientKnownRequestError: class PrismaClientKnownRequestError extends Error {
            code = "P1001";
        },
        PrismaClientRustPanicError: class PrismaClientRustPanicError extends Error {},
        PrismaClientUnknownRequestError: class PrismaClientUnknownRequestError extends Error {},
    };
    jest.doMock("../../utils/db", () => ({ prisma, Prisma }));
    jest.doMock("@prisma/client", () => ({ Prisma }));
    jest.doMock("../../utils/logger", () => ({ logger }));
    jest.doMock("../artistEnrichment", () => ({
        enrichSimilarArtist,
    }));
    jest.doMock("../../services/lastfm", () => ({ lastFmService }));

    jest.doMock("../../config", () => ({
        config: {
            features: {
                audioAnalysis: true,
                discovery: true,
                autoPlaylists: true,
                ...(options?.configFeatures || {}),
            },
            workers: {
                get enrichmentClaimTtlMs() {
                    const parsed = Number.parseInt(
                        process.env.ENRICHMENT_CLAIM_TTL_MS || "900000",
                        10,
                    );
                    return Number.isFinite(parsed) && parsed > 0
                        ? parsed
                        : 900_000;
                },
            },
            analysisQueues: {
                audioMaxDepth: 100,
                vibeMaxDepth: 100,
                reservationTtlSeconds: 3600,
            },
        },
    }));
    jest.doMock("p-limit", () =>
        jest.fn(() => (fn: () => Promise<unknown>) => fn()),
    );
    jest.doMock("ioredis", () => jest.fn());
    return { prisma, ...redis, ...services };
}

describe("enrichment startup and progress", () => {
    it("reports progress and supports targeted reset helpers", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");

        const progress = await enrichment.getEnrichmentProgress();
        expect(progress.artists.total).toBe(4);
        expect(progress.trackTags.total).toBe(10);
        expect(progress.audioAnalysis.completed).toBe(4);
        expect(progress.clapEmbeddings.completed).toBe(2);
        expect(progress.coreComplete).toBe(false);
        const embeddingCountCall = (
            prisma.$queryRaw as jest.Mock
        ).mock.calls.find(([query]) =>
            query.join(" ").includes("FROM track_embeddings te"),
        );
        expect(embeddingCountCall?.[0].join(" ")).toContain("te.space_id =");
        expect(embeddingCountCall?.slice(1)).toContain("space-active");

        await expect(enrichment.resetArtistsOnly()).resolves.toEqual({
            count: 3,
        });
        await expect(enrichment.resetMoodTagsOnly()).resolves.toEqual({
            count: 8,
        });
        expect(prisma.artist.updateMany).toHaveBeenCalled();
        expect(prisma.track.updateMany).toHaveBeenCalled();
    });

    it("caps CLAP progress below 100 while any CLAP work remains", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            3201,
            [{ count: BigInt(3201) }],
            3201,
            3201,
            0,
            0,
            0,
            [{ count: BigInt(3200) }],
            0,
            0,
        ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const progress = await enrichment.getEnrichmentProgress();

        expect(progress.clapEmbeddings.pending).toBe(1);
        expect(progress.clapEmbeddings.progress).toBe(99);
    });

    it("derives CLAP failed counts from track vibe status to avoid phantom pending work", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            1,
            [{ count: BigInt(1) }],
            1,
            1,
            0,
            0,
            0,
            [{ count: BigInt(0) }],
            0,
            1,
        ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const progress = await enrichment.getEnrichmentProgress();

        expect(progress.clapEmbeddings.failed).toBe(1);
        expect(progress.clapEmbeddings.pending).toBe(0);
        expect(progress.isFullyComplete).toBe(true);
    });

    it.each([true, false])(
        "checks background work only when audio analysis is enabled (%s)",
        async (audioAnalysis) => {
            const { prisma, queueRedisPrimary } = setupUnifiedEnrichmentMocks({
                configFeatures: { audioAnalysis },
            });
            (prisma.$transaction as jest.Mock).mockResolvedValue([
                [{ enrichmentStatus: "completed", _count: 2 }],
                10,
                [{ count: 10n }],
                10,
                0,
                10,
                0,
                0,
                [{ count: 0n }],
                0,
                0,
            ]);
            const worker = await import("../unifiedEnrichment");
            const progress = await worker.getEnrichmentProgress();
            expect(progress.coreComplete).toBe(true);
            expect(progress.audioAnalysis.pending).toBe(10);
            expect(progress.isFullyComplete).toBe(!audioAnalysis);
            expect(queueRedisPrimary.llen).toHaveBeenCalledTimes(
                audioAnalysis ? 1 : 0,
            );
        },
    );

    it.each([true, false])(
        "requires a confirmed empty queue for enabled embeddings (%s)",
        async (vibeEmbeddings) => {
            const {
                prisma,
                queueRedisPrimary,
                queueRedisRecovery,
                getFeatures,
            } = setupUnifiedEnrichmentMocks();
            (prisma.$transaction as jest.Mock).mockResolvedValue([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                [{ count: 1n }],
                1,
                1,
                0,
                0,
                0,
                [{ count: 1n }],
                0,
                0,
            ]);
            getFeatures.mockResolvedValue({ vibeEmbeddings });
            queueRedisPrimary.llen.mockRejectedValueOnce(
                new Error("Command timed out"),
            );
            queueRedisRecovery.llen.mockRejectedValueOnce(
                new Error("Command timed out"),
            );
            const worker = await import("../unifiedEnrichment");
            const progress = await worker.getEnrichmentProgress();
            expect(progress.isFullyComplete).toBe(!vibeEmbeddings);
            expect(progress.clapEmbeddings.progress).toBe(
                vibeEmbeddings ? 99 : 100,
            );
            expect(queueRedisPrimary.llen).toHaveBeenCalledTimes(
                vibeEmbeddings ? 1 : 0,
            );
        },
    );

    it("settles the active cycle and idle update before retiring Redis", async () => {
        jest.useFakeTimers();
        const { enrichmentStateService: state, queueRedisPrimary } =
            setupUnifiedEnrichmentMocks();
        const worker = await import("../unifiedEnrichment");
        await worker.getEnrichmentProgress();
        const setRuntime =
            worker.__unifiedEnrichmentTestables.__setRuntimeStateForTests;
        setRuntime({ isRunning: true });
        let finish!: () => void;
        const pending = new Promise<undefined>((resolve) => {
            finish = () => resolve(undefined);
        });
        state.updateState.mockReturnValueOnce(pending);
        const stopping = worker.stopUnifiedEnrichmentWorker();
        await jest.advanceTimersByTimeAsync(200);
        expect(state.updateState).not.toHaveBeenCalled();
        expect(queueRedisPrimary.disconnect).not.toHaveBeenCalled();
        setRuntime({ isRunning: false });
        await jest.advanceTimersByTimeAsync(100);
        expect(state.updateState).toHaveBeenCalledWith({
            status: "idle",
            currentPhase: null,
        });
        expect(queueRedisPrimary.disconnect).not.toHaveBeenCalled();
        finish();
        await stopping;
        expect(queueRedisPrimary.disconnect).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
    });

    it("skips both startup and interval work when another worker owns the cycle", async () => {
        jest.useFakeTimers();
        const {
            claimRedisPrimary: claim,
            prisma,
            enrichmentStateService,
        } = setupUnifiedEnrichmentMocks();
        claim.set.mockResolvedValue(null);
        const worker = await import("../unifiedEnrichment");
        await worker.startUnifiedEnrichmentWorker();
        try {
            expect(
                enrichmentStateService.initializeState,
            ).not.toHaveBeenCalled();
            expect(enrichmentStateService.clear).not.toHaveBeenCalled();
            await jest.advanceTimersByTimeAsync(10_000);
            expect(claim.set.mock.calls.length).toBeGreaterThanOrEqual(2);
            expect(claim.set).toHaveBeenCalledWith(
                "enrichment:cycle:claim",
                expect.any(String),
                "EX",
                expect.any(Number),
                "NX",
            );
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(prisma.artist.findMany).not.toHaveBeenCalled();
            expect(claim.eval).not.toHaveBeenCalled();
        } finally {
            await worker.stopUnifiedEnrichmentWorker();
        }
    });

    it.each([new Error("Connection is closed"), "Connection is closed"])(
        "recovers a progress read once after %s",
        async (failure) => {
            const {
                queueRedisPrimary,
                queueRedisRecovery,
                createIORedisClient,
            } = setupUnifiedEnrichmentMocks();
            queueRedisPrimary.llen.mockRejectedValueOnce(failure);
            const worker = await import("../unifiedEnrichment");
            const progress = await worker.getEnrichmentProgress();
            expect(createIORedisClient).toHaveBeenCalledWith(
                "enrichment-queue",
                expect.objectContaining({
                    autoResendUnfulfilledCommands: false,
                    maxRetriesPerRequest: 0,
                    commandTimeout: 10_000,
                }),
            );
            expect(queueRedisPrimary.disconnect).toHaveBeenCalledTimes(1);
            expect(queueRedisRecovery.llen).toHaveBeenCalledTimes(1);
            expect(queueRedisRecovery.llen).toHaveBeenCalledWith(
                "audio:clap:queue",
            );
            expect(progress.audioAnalysis.completed).toBe(4);
        },
    );

    it("does not reopen a queue retired during a progress read", async () => {
        const { queueRedisPrimary, queueRedisRecovery, logger } =
            setupUnifiedEnrichmentMocks();
        const worker = await import("../unifiedEnrichment");
        queueRedisPrimary.llen.mockImplementationOnce(async () => {
            await worker.stopUnifiedEnrichmentWorker();
            throw new Error("Connection is closed");
        });
        await worker.getEnrichmentProgress();
        expect(queueRedisPrimary.disconnect).toHaveBeenCalledTimes(1);
        expect(queueRedisRecovery.llen).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it("stops before reading retry state if shutdown ends during selection", async () => {
        const { prisma, queueRedisPrimary } = setupUnifiedEnrichmentMocks();
        const worker = await import("../unifiedEnrichment");
        (prisma.track.findMany as jest.Mock).mockImplementationOnce(
            async () => {
                await worker.stopUnifiedEnrichmentWorker();
                return [{ id: "a", filePath: "a.flac" }];
            },
        );
        expect(await worker.reRunVibeEmbeddingsOnly()).toBe(0);
        expect(queueRedisPrimary.mget).not.toHaveBeenCalled();
    });

    it.each(["reply", "disconnect"])(
        "stops during a vibe retry read before %s",
        async (result) => {
            const { prisma, queueRedisPrimary, queueRedisRecovery, logger } =
                setupUnifiedEnrichmentMocks();
            (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
                { id: "a", filePath: "a.flac" },
            ]);
            const worker = await import("../unifiedEnrichment");
            queueRedisPrimary.mget.mockImplementationOnce(async () => {
                await worker.stopUnifiedEnrichmentWorker();
                if (result === "disconnect")
                    throw new Error("Connection is closed");
                return [null];
            });
            expect(await worker.reRunVibeEmbeddingsOnly()).toBe(0);
            expect(queueRedisPrimary.disconnect).toHaveBeenCalledTimes(1);
            expect(queueRedisPrimary.eval).not.toHaveBeenCalled();
            expect(queueRedisRecovery.eval).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalled();
        },
    );

    it("allows queue reads after an explicit worker restart", async () => {
        const { queueRedisPrimary } = setupUnifiedEnrichmentMocks();
        const worker = await import("../unifiedEnrichment");
        await worker.stopUnifiedEnrichmentWorker();
        try {
            await worker.startUnifiedEnrichmentWorker();
            await worker.getEnrichmentProgress();
            expect(queueRedisPrimary.llen).toHaveBeenCalledWith(
                "audio:clap:queue",
            );
        } finally {
            await worker.stopUnifiedEnrichmentWorker();
        }
    });

    it("stops a batch after its last confirmed admission during shutdown", async () => {
        const { prisma, queueRedisPrimary } = setupUnifiedEnrichmentMocks();
        (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "a", filePath: "a.flac", duration: 120 },
            { id: "b", filePath: "b.flac", duration: 140 },
        ]);
        const worker = await import("../unifiedEnrichment");
        queueRedisPrimary.eval.mockImplementationOnce(async () => {
            await worker.stopUnifiedEnrichmentWorker();
            return 1;
        });
        expect(await worker.reRunAudioAnalysisOnly()).toBe(1);
        expect(queueRedisPrimary.eval).toHaveBeenCalledTimes(1);
    });

    it("keeps a Redis reply error out of reconnects and progress logs", async () => {
        const { queueRedisPrimary, queueRedisRecovery, logger } =
            setupUnifiedEnrichmentMocks();
        queueRedisPrimary.llen.mockRejectedValueOnce(
            Object.assign(new Error("EPIPE private-metadata"), {
                name: "ReplyError",
            }),
        );
        const worker = await import("../unifiedEnrichment");
        await worker.getEnrichmentProgress();
        expect(queueRedisPrimary.disconnect).not.toHaveBeenCalled();
        expect(queueRedisRecovery.llen).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("CLAP queue length"),
            { reason: "unknown" },
        );
    });

    it("supports force full-enrichment flags while safely no-oping when claim is held", async () => {
        const {
            prisma,
            claimRedisPrimary,
            enrichmentStateService,
            enrichmentFailureService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment({
            forceVibeRebuild: true,
            forceMoodBucketBackfill: true,
        });

        expect(enrichmentStateService.initializeState).toHaveBeenCalledTimes(1);
        expect(
            enrichmentFailureService.reconcileWithLiveState,
        ).toHaveBeenCalledTimes(1);
        expect(enrichmentStateService.updateState).toHaveBeenCalledWith(
            expect.objectContaining({
                pendingMoodBucketBackfill: true,
                moodBucketBackfillInProgress: false,
            }),
        );
        expect(prisma.artist.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                data: { enrichmentStatus: "pending" },
            }),
        );
        expect(prisma.trackEmbedding.deleteMany).not.toHaveBeenCalled();
        expect(prisma.track.updateMany).toHaveBeenCalledWith({
            where: { origin: "LOCAL", removedAt: null },
            data: expect.objectContaining({
                vibeAnalysisStatus: "pending",
                vibeAnalysisGeneration: { increment: 1 },
            }),
        });
        expect(enrichmentFailureService.clearAllFailures).toHaveBeenCalledWith(
            "vibe",
        );
        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
    });

    it("recreates claim redis client when immediate trigger hits a closed connection", async () => {
        const { claimRedisPrimary, claimRedisRecovery } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockRejectedValueOnce(
            new Error("Connection is closed"),
        );
        (claimRedisRecovery.set as jest.Mock).mockResolvedValueOnce(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.triggerEnrichmentNow();

        expect(claimRedisPrimary.disconnect).toHaveBeenCalledTimes(1);
        expect(claimRedisRecovery.set).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
    });

    it("initializes startup state under the cycle claim and subscribes to controls", async () => {
        jest.useFakeTimers();
        const { enrichmentStateService, controlSubscriber, claimRedisPrimary } =
            setupUnifiedEnrichmentMocks();
        claimRedisPrimary.set.mockResolvedValueOnce("OK");

        const enrichment = await import("../unifiedEnrichment");
        await enrichment.startUnifiedEnrichmentWorker();

        expect(enrichmentStateService.clear).not.toHaveBeenCalled();
        expect(enrichmentStateService.initializeState).toHaveBeenCalledWith({
            key: "enrichment:cycle:claim",
            token: claimRedisPrimary.set.mock.calls[0][1],
        });
        expect(controlSubscriber.subscribe).toHaveBeenCalledWith(
            "enrichment:control",
        );

        await enrichment.stopUnifiedEnrichmentWorker();
    });

    it("handles an invalid interval read after a startup conflict without retrying repair", async () => {
        jest.useFakeTimers();
        const {
            enrichmentStateService: state,
            claimRedisPrimary: claim,
            prisma,
            logger,
        } = setupUnifiedEnrichmentMocks();
        const { EnrichmentConflict } =
            await import("../../services/enrichmentCommit");
        state.initializeState.mockRejectedValueOnce(new EnrichmentConflict());
        claim.set.mockResolvedValue("OK");
        const worker = await import("../unifiedEnrichment");
        await worker.startUnifiedEnrichmentWorker();
        try {
            const { InvalidEnrichmentSnapshot } =
                await import("../../services/enrichmentSnapshot");
            state.getState.mockRejectedValueOnce(
                new InvalidEnrichmentSnapshot(),
            );
            await jest.advanceTimersByTimeAsync(15_000);
            expect(claim.set).toHaveBeenCalledTimes(2);
            expect(logger.warn.mock.calls).toEqual([
                ["Skipping enrichment interval after cycle failure"],
            ]);
            expect(logger.error).not.toHaveBeenCalled();
            expect(state.initializeState).toHaveBeenCalledTimes(1);
            expect(prisma.artist.findMany).not.toHaveBeenCalled();
        } finally {
            await worker.stopUnifiedEnrichmentWorker();
        }
    });

    it("skips the progress snapshot transaction on authoritative idle ticks", async () => {
        const { prisma, enrichmentStateService } =
            setupUnifiedEnrichmentMocks();
        (enrichmentStateService.getState as jest.Mock).mockResolvedValue({
            status: "idle",
            completionNotificationSent: true,
            coreCacheCleared: true,
            fullCacheCleared: true,
            pendingMoodBucketBackfill: false,
            moodBucketBackfillInProgress: false,
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.artist.findMany).not.toHaveBeenCalled();
        expect(prisma.track.findMany).not.toHaveBeenCalled();
    });

    it("runs working-state ticks through the existing ordered phases", async () => {
        const {
            prisma,
            enrichmentStateService,
            audioAnalysisCleanupService,
            vibeAnalysisCleanupService,
        } = setupUnifiedEnrichmentMocks();
        (enrichmentStateService.getState as jest.Mock).mockResolvedValue({
            status: "running",
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            lastRunTime: 0,
        });

        await enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false);

        expect(prisma.$transaction).toHaveBeenCalled();
        expect(prisma.artist.findMany).toHaveBeenCalled();
        expect(prisma.track.findMany).toHaveBeenCalled();
        expect(
            audioAnalysisCleanupService.cleanupStaleProcessing,
        ).toHaveBeenCalled();
        expect(
            vibeAnalysisCleanupService.cleanupStaleProcessing,
        ).toHaveBeenCalled();
        const phases = (
            enrichmentStateService.updateState as jest.Mock
        ).mock.calls
            .map(([update]) => update.currentPhase)
            .filter(Boolean);
        expect(phases.slice(0, 5)).toEqual([
            "artists",
            "tracks",
            "audio",
            "vibe",
            "podcasts",
        ]);
    });

    it("memoizes repeated progress reads inside the three-second TTL", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.getEnrichmentProgress();
        await enrichment.getEnrichmentProgress();

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it("handles state update failures during stop without crashing teardown", async () => {
        const { enrichmentStateService } = setupUnifiedEnrichmentMocks();
        (enrichmentStateService.updateState as jest.Mock).mockRejectedValueOnce(
            new Error("state write failed"),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await expect(
            enrichment.stopUnifiedEnrichmentWorker(),
        ).resolves.toBeUndefined();
    });

    it("retries enrichment progress DB reads on transient prisma errors", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        const retryable = new Prisma.PrismaClientKnownRequestError(
            "temporary db issue",
        );
        (prisma.$transaction as jest.Mock)
            .mockRejectedValueOnce(retryable)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 3 }],
                10,
                6,
                4,
                3,
                2,
                1,
                [{ count: BigInt(2) }],
                1,
                1,
            ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const progress = await enrichment.getEnrichmentProgress();

        expect(progress.artists.completed).toBe(3);
        expect(prisma.$connect).toHaveBeenCalledTimes(1);
        expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it("disconnects and retries on too-many-connections prisma progress errors", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        const retryable = new Prisma.PrismaClientKnownRequestError(
            "too many clients",
        ) as any;
        retryable.code = "P2037";
        (prisma.$transaction as jest.Mock)
            .mockRejectedValueOnce(retryable)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 3 }],
                10,
                6,
                4,
                3,
                2,
                1,
                [{ count: BigInt(2) }],
                1,
                1,
            ]);
        (prisma.$disconnect as jest.Mock).mockResolvedValueOnce(undefined);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const progress = await enrichment.getEnrichmentProgress();

        expect(progress.artists.completed).toBe(3);
        expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
        expect(prisma.$connect).toHaveBeenCalledTimes(1);
    });
});

describe("enrichment phases and reruns", () => {
    it.each([
        { outcome: "queued", first: 1, calls: 2, total: 2 },
        { outcome: "duplicate", first: 0, calls: 2, total: 1 },
        { outcome: "full", first: -1, calls: 1, total: 0 },
    ])(
        "reads one bounded audio page when the first admission is $outcome",
        async ({ first, calls, total }) => {
            const { prisma, queueRedisPrimary, logger } =
                setupUnifiedEnrichmentMocks();
            (prisma.track.findMany as jest.Mock).mockResolvedValue([
                { id: "a", filePath: "a.flac", duration: 120 },
                { id: "b", filePath: "b.flac", duration: 140 },
            ]);
            queueRedisPrimary.eval.mockResolvedValueOnce(first);
            const worker = await import("../unifiedEnrichment");
            expect(await worker.reRunAudioAnalysisOnly()).toBe(total);
            expect(prisma.track.findMany).toHaveBeenCalledTimes(1);
            expect(prisma.track.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    take: 100,
                    where: {
                        analysisStatus: "pending",
                        origin: "LOCAL",
                        removedAt: null,
                    },
                }),
            );
            expect(queueRedisPrimary.eval).toHaveBeenCalledTimes(calls);
            expect(prisma.track.update).not.toHaveBeenCalled();
            const summaries = logger.debug.mock.calls.filter(([message]) =>
                String(message).includes("tracks for audio analysis"),
            );
            expect(summaries).toHaveLength(total > 0 ? 1 : 0);
        },
    );

    it("re-runs vibe embeddings when available and queues missing embeddings", async () => {
        const { prisma, queueRedisPrimary, getFeatures } =
            setupUnifiedEnrichmentMocks();
        getFeatures.mockResolvedValueOnce({ vibeEmbeddings: true });
        (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "track-v1",
                filePath: "/music/v1.flac",
                vibeAnalysisStatus: null,
            },
            {
                id: "track-v2",
                filePath: "/music/v2.flac",
                vibeAnalysisStatus: "pending",
            },
        ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const queued = await enrichment.reRunVibeEmbeddingsOnly();

        expect(prisma.track.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: [
                        { vibeAnalysisStatus: "pending" },
                        {
                            vibeAnalysisStatus: null,
                            embeddings: {
                                none: { spaceId: "space-active" },
                            },
                        },
                        {
                            vibeAnalysisStatus: "completed",
                            embeddings: {
                                none: { spaceId: "space-active" },
                            },
                        },
                    ],
                }),
                take: 100,
            }),
        );
        expect(prisma.track.update).not.toHaveBeenCalled();
        expect(queueRedisPrimary.eval).toHaveBeenCalledTimes(2);
        expect(queued).toBe(2);
    });

    it("skips vibe embedding rerun when feature detection reports unavailable", async () => {
        const { prisma, queueRedisPrimary, getFeatures } =
            setupUnifiedEnrichmentMocks();
        getFeatures.mockResolvedValueOnce({ vibeEmbeddings: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const queued = await enrichment.reRunVibeEmbeddingsOnly();

        expect(prisma.track.findMany).not.toHaveBeenCalled();
        expect(queueRedisPrimary.eval).not.toHaveBeenCalled();
        expect(queued).toBe(0);
    });

    it("re-runs artists-only flow by resetting artists and invoking a claimed cycle", async () => {
        const { prisma, claimRedisPrimary } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.reRunArtistsOnly();

        expect(prisma.artist.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { enrichmentStatus: "completed" },
                data: { enrichmentStatus: "pending", lastEnriched: null },
            }),
        );
        expect(claimRedisPrimary.set).toHaveBeenCalledTimes(1);
        expect(claimRedisPrimary.eval).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ count: 3 });
    });

    it("re-runs mood-tags-only flow by resetting tags and invoking a claimed cycle", async () => {
        const { prisma, claimRedisPrimary } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.reRunMoodTagsOnly();

        expect(prisma.track.updateMany).toHaveBeenCalledWith({
            where: { origin: "LOCAL", removedAt: null },
            data: { lastfmTags: [] },
        });
        expect(claimRedisPrimary.set).toHaveBeenCalledTimes(1);
        expect(claimRedisPrimary.eval).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ count: 8 });
    });

    it("keeps stored mood tags when Last.fm cannot send them again", async () => {
        const { prisma, claimRedisPrimary, lastFmService } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValue("OK");
        (lastFmService.verifyReadAccess as jest.Mock).mockResolvedValue(false);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await expect(enrichment.reRunMoodTagsOnly()).rejects.toThrow(
            "Last.fm cannot send mood tags",
        );
        expect(prisma.track.updateMany).not.toHaveBeenCalled();

        await enrichment.runFullEnrichment();
        expect(prisma.track.updateMany).toHaveBeenCalledWith({
            where: { origin: "LOCAL", removedAt: null },
            data: { analysisStatus: "pending" },
        });
    });

    it("checks a refused key again before it looks up songs", async () => {
        const { prisma, claimRedisPrimary, lastFmService } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValue("OK");
        const order: string[] = [];
        const note = (step: string, answer: unknown) => async () => {
            order.push(step);
            return answer;
        };
        (lastFmService.refreshApiKey as jest.Mock).mockImplementation(
            note("refresh", undefined),
        );
        (lastFmService.hasReadAccess as jest.Mock).mockImplementation(
            note("known", false),
        );
        (lastFmService.getTrackInfo as jest.Mock).mockImplementation(
            note("song", null),
        );
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) =>
                query?.include?.album
                    ? [
                          {
                              id: "new",
                              title: "New",
                              album: { artist: { name: "Artist" } },
                          },
                      ]
                    : [],
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.reRunMoodTagsOnly();

        expect(order).toEqual(["refresh", "known", "song"]);
        // Once before the tags are cleared, once before the lookups.
        expect(lastFmService.verifyReadAccess).toHaveBeenCalledTimes(2);
    });

    it("runs a claimed full enrichment cycle without crashing when no pending artist/track rows exist", async () => {
        const {
            claimRedisPrimary,
            audioAnalysisCleanupService,
            vibeAnalysisCleanupService,
            prisma,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(
            audioAnalysisCleanupService.cleanupStaleProcessing,
        ).toHaveBeenCalled();
        expect(
            vibeAnalysisCleanupService.cleanupStaleProcessing,
        ).toHaveBeenCalledTimes(1);
        expect(claimRedisPrimary.eval).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
    });

    it.each([
        {
            method: "reRunAudioAnalysisOnly",
            queueKey: "audio:analysis:queue",
            reason: "ECONNRESET",
            calls: 1,
            disconnects: 1,
            total: 0,
        },
        {
            method: "reRunVibeEmbeddingsOnly",
            queueKey: "audio:clap:queue",
            reason: "ECONNRESET",
            calls: 1,
            disconnects: 1,
            total: 0,
        },
        {
            method: "reRunVibeEmbeddingsOnly",
            queueKey: "audio:clap:queue",
            reason: "unknown",
            calls: 2,
            disconnects: 0,
            total: 1,
        },
    ] as const)(
        "$method stops on a lost reply and skips an individual rejected entry ($reason)",
        async ({ method, queueKey, reason, calls, disconnects, total }) => {
            const { prisma, queueRedisPrimary, queueRedisRecovery, logger } =
                setupUnifiedEnrichmentMocks();
            (prisma.track.findMany as jest.Mock).mockResolvedValue([
                {
                    id: "a",
                    filePath: "private-path",
                    duration: 120,
                    title: "private-title",
                },
                { id: "b", filePath: "b.flac", duration: 140 },
            ]);
            queueRedisPrimary.eval.mockRejectedValueOnce(
                new Error(`${reason} private-reply`),
            );
            const worker = await import("../unifiedEnrichment");
            expect(await worker[method]()).toBe(total);
            expect(queueRedisPrimary.eval).toHaveBeenCalledTimes(calls);
            expect(queueRedisPrimary.disconnect).toHaveBeenCalledTimes(
                disconnects,
            );
            expect(queueRedisRecovery.eval).not.toHaveBeenCalled();
            expect(prisma.track.update).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith(
                "Queue admission failed",
                { queueKey, reason },
            );
        },
    );

    it("marks completion notification as sent without notifying when no new work existed", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            queueRedisPrimary,
            notificationService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.track.count as jest.Mock).mockResolvedValue(0);
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 0 }],
            0,
            0,
            0,
            0,
            0,
            0,
            [{ count: BigInt(0) }],
            0,
            0,
        ]);
        (queueRedisPrimary.scan as jest.Mock)
            .mockResolvedValueOnce(["0", ["mixes:core"]])
            .mockResolvedValueOnce(["0", ["mixes:full"]]);
        (queueRedisPrimary.del as jest.Mock).mockResolvedValue(1);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: false })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: false })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
        expect(queueRedisPrimary.scan).toHaveBeenCalledTimes(2);
        expect(queueRedisPrimary.keys).not.toHaveBeenCalled();
        expect(queueRedisPrimary.del).toHaveBeenCalledTimes(2);
        expect(enrichmentStateService.updateState).toHaveBeenCalledWith(
            expect.objectContaining({ completionNotificationSent: true }),
        );
        expect(notificationService.notifySystem).not.toHaveBeenCalled();
        expect(notificationService.create).not.toHaveBeenCalled();
    });

    it("runs pending mood-bucket backfill and sends completion notifications when work was outstanding", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            queueRedisPrimary,
            moodBucketService,
            notificationService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.track.count as jest.Mock).mockResolvedValue(0);
        (prisma.user.findMany as jest.Mock).mockResolvedValue([
            { id: "user-1" },
        ]);
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                1,
                1,
                0,
                0,
                0,
                [{ count: BigInt(1) }],
                0,
                0,
            ]);
        (queueRedisPrimary.scan as jest.Mock)
            .mockResolvedValueOnce(["0", ["mixes:core"]])
            .mockResolvedValueOnce(["0", ["mixes:full"]]);
        (queueRedisPrimary.del as jest.Mock).mockResolvedValue(1);
        (moodBucketService.backfillAllTracks as jest.Mock).mockResolvedValue({
            processed: 3,
            assigned: 3,
        });
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: false })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: true,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: false })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment({
            forceMoodBucketBackfill: true,
        });

        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
        expect(moodBucketService.backfillAllTracks).toHaveBeenCalledTimes(1);
        expect(notificationService.notifySystem).toHaveBeenCalledWith(
            "user-1",
            "Enrichment Complete",
            expect.stringContaining("Enriched"),
        );
        expect(enrichmentStateService.updateState).toHaveBeenCalledWith(
            expect.objectContaining({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            }),
        );
    });

    it("processes pending artist and track-tag phases with successful enrichment writes", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            lastFmService,
            enrichSimilarArtist,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "artist-1",
                name: "Artist One",
                mbid: "artist-mbid-1",
            },
        ]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) {
                    return [
                        {
                            id: "track-1",
                            title: "Track One",
                            albumId: "album-1",
                            filePath: "/music/track-1.flac",
                            album: { artist: { name: "Artist One" } },
                        },
                    ];
                }
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [];
                }
                return [];
            },
        );
        (lastFmService.getTrackInfo as jest.Mock).mockResolvedValueOnce({
            toptags: { tag: [{ name: "Chill" }, { name: "Alt Rock" }] },
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(result.artists).toBe(1);
        expect(result.tracks).toBe(1);
        expect(enrichSimilarArtist).toHaveBeenCalledWith(
            expect.objectContaining({ id: "artist-1" }),
        );
        expect(prisma.track.update).toHaveBeenCalledWith({
            where: { id: "track-1" },
            data: {
                lastfmTags: expect.arrayContaining(["chill"]),
            },
        });
    });

    it("records artist enrichment failures and continues the cycle", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichSimilarArtist,
            enrichmentFailureService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "artist-fail-1",
                name: "Artist Fail",
                mbid: "mbid-fail",
            },
        ]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) return [];
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [];
                }
                return [];
            },
        );
        (enrichSimilarArtist as jest.Mock).mockRejectedValueOnce(
            new Error("Timeout enriching artist: Artist Fail"),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(result.artists).toBe(0);
        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                entityType: "artist",
                entityId: "artist-fail-1",
                errorCode: "TIMEOUT_ERROR",
            }),
        );
    });

    it("records track-tag enrichment failures when Last.fm lookups fail", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            lastFmService,
            enrichmentFailureService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) {
                    return [
                        {
                            id: "track-fail-1",
                            title: "Track Fail",
                            albumId: "album-fail-1",
                            filePath: "/music/fail.flac",
                            album: { artist: { name: "Artist Fail" } },
                        },
                    ];
                }
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [];
                }
                return [];
            },
        );
        (lastFmService.getTrackInfo as jest.Mock).mockRejectedValueOnce(
            new Error("Timeout fetching track tags"),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(result.tracks).toBe(0);
        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                entityType: "track",
                entityId: "track-fail-1",
                errorCode: "TIMEOUT_ERROR",
            }),
        );
    });

    it.each([
        [2, false],
        [3, true],
    ])(
        "after %i failed tag lookups, gives up on the song: %s",
        async (retryCount, givesUp) => {
            const {
                prisma,
                lastFmService,
                enrichmentFailureService,
                claimRedisPrimary,
            } = setupUnifiedEnrichmentMocks();
            (claimRedisPrimary.set as jest.Mock).mockResolvedValue("OK");
            (prisma.track.findMany as jest.Mock).mockImplementation(
                async (query?: any) =>
                    query?.include?.album
                        ? [
                              {
                                  id: "stuck",
                                  title: "Stuck",
                                  album: { artist: { name: "Artist" } },
                              },
                          ]
                        : [],
            );
            (lastFmService.getTrackInfo as jest.Mock).mockRejectedValue(
                new Error("down"),
            );
            (
                enrichmentFailureService.recordFailure as jest.Mock
            ).mockResolvedValue({ retryCount, maxRetries: 3 });

            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const enrichment = require("../unifiedEnrichment");
            await enrichment.runFullEnrichment();

            expect(enrichmentFailureService.recordFailure).toHaveBeenCalled();
            const done = {
                where: { id: "stuck" },
                data: { lastfmTags: ["_not_found"] },
            };
            if (givesUp) expect(prisma.track.update).toHaveBeenCalledWith(done);
            else expect(prisma.track.update).not.toHaveBeenCalled();
        },
    );

    it("times out stalled Last.fm track lookups and records timeout failures", async () => {
        jest.useFakeTimers();
        const { prisma, lastFmService, enrichmentFailureService } =
            setupUnifiedEnrichmentMocks();
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) {
                    return [
                        {
                            id: "track-timeout-1",
                            title: "Track Timeout",
                            albumId: "album-timeout-1",
                            filePath: "/music/timeout.flac",
                            album: { artist: { name: "Artist Timeout" } },
                        },
                    ];
                }
                return [];
            },
        );
        (lastFmService.getTrackInfo as jest.Mock).mockImplementation(
            () => new Promise(() => undefined),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const runPromise =
            enrichment.__unifiedEnrichmentTestables.enrichTrackTagsBatch();

        await jest.advanceTimersByTimeAsync(30_001);
        await expect(runPromise).resolves.toBe(0);
        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                entityType: "track",
                entityId: "track-timeout-1",
                errorCode: "TIMEOUT_ERROR",
            }),
        );
    });

    it("keeps processing audio queue when one track fails to enqueue", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            queueRedisPrimary,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) return [];
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [
                        {
                            id: "audio-1",
                            filePath: "/music/audio-1.flac",
                            title: "Audio 1",
                            duration: 120,
                        },
                        {
                            id: "audio-2",
                            filePath: "/music/audio-2.flac",
                            title: "Audio 2",
                            duration: 130,
                        },
                    ];
                }
                return [];
            },
        );
        (queueRedisPrimary.rpush as jest.Mock)
            .mockRejectedValueOnce(new Error("push failed"))
            .mockResolvedValueOnce(1);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(queueRedisPrimary.rpush).toHaveBeenCalledTimes(2);
        expect(result.audioQueued).toBe(1);
        expect(logger.error).toHaveBeenCalledWith("Queue admission failed", {
            queueKey: "audio:analysis:queue",
            reason: "unknown",
        });
    });

    it("refreshes stale podcast feeds during the podcast phase", async () => {
        const { claimRedisPrimary, prisma, getFeatures, refreshPodcastFeed } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) return [];
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [];
                }
                return [];
            },
        );
        (prisma.podcast.count as jest.Mock).mockResolvedValueOnce(1);
        (prisma.podcast.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "podcast-1", title: "Podcast One" },
        ]);
        (refreshPodcastFeed as jest.Mock).mockResolvedValueOnce({
            newEpisodesCount: 2,
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(refreshPodcastFeed).toHaveBeenCalledWith("podcast-1");
    });

    it("handles non-retryable claim redis errors by skipping the cycle", async () => {
        const { claimRedisPrimary, logger } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockRejectedValueOnce(
            new Error("permission denied"),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.triggerEnrichmentNow();

        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
        expect(claimRedisPrimary.disconnect).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining(
                "Failed to claim immediate enrichment cycle; skipping cycle",
            ),
            expect.any(Error),
        );
    });

    it("reacts to enrichment control channel pause/resume/stop messages", async () => {
        const { controlSubscriber, claimRedisPrimary, logger } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.startUnifiedEnrichmentWorker();

        const messageHandler = (
            controlSubscriber.on as jest.Mock
        ).mock.calls.find((call: any[]) => call[0] === "message")?.[1];
        expect(messageHandler).toBeTruthy();

        messageHandler("enrichment:control", "pause");
        messageHandler("enrichment:control", "resume");
        messageHandler("enrichment:control", "stop");

        expect(logger.debug).toHaveBeenCalledWith("Paused");
        expect(logger.debug).toHaveBeenCalledWith("Resumed");
        expect(logger.debug).toHaveBeenCalledWith(
            "Stopping gracefully - completing current item...",
        );

        await enrichment.stopUnifiedEnrichmentWorker();
    });
});

describe("enrichment completion and recovery", () => {
    it("creates error completion notifications when failures occurred in the session", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            lastFmService,
            queueRedisPrimary,
            enrichmentStateService,
            notificationService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) {
                    return [
                        {
                            id: "track-failure-notify",
                            title: "Track Failure Notify",
                            albumId: "album-1",
                            filePath: "/music/t.flac",
                            album: { artist: { name: "Artist One" } },
                        },
                    ];
                }
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [];
                }
                return [];
            },
        );
        (lastFmService.getTrackInfo as jest.Mock).mockRejectedValueOnce(
            new Error("Timeout while reading Last.fm"),
        );
        (prisma.user.findMany as jest.Mock).mockResolvedValue([
            { id: "user-1" },
        ]);
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                1,
                1,
                0,
                0,
                0,
                [{ count: BigInt(1) }],
                0,
                0,
            ]);
        (queueRedisPrimary.scan as jest.Mock)
            .mockResolvedValueOnce(["0", []])
            .mockResolvedValueOnce(["0", []]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(notificationService.create).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: "user-1",
                type: "error",
                title: "Enrichment Completed with Errors",
            }),
        );
        expect(notificationService.notifySystem).toHaveBeenCalledWith(
            "user-1",
            "Enrichment Complete",
            expect.any(String),
        );
    });

    it("logs completion notification send failures without crashing the cycle", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            queueRedisPrimary,
            enrichmentStateService,
            notificationService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) return [];
                if (
                    query?.where?.analysisStatus === "pending" &&
                    query?.select?.filePath
                ) {
                    return [];
                }
                return [];
            },
        );
        (prisma.user.findMany as jest.Mock).mockResolvedValue([
            { id: "user-1" },
        ]);
        (notificationService.notifySystem as jest.Mock).mockRejectedValueOnce(
            new Error("notify failed"),
        );
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                1,
                1,
                0,
                0,
                0,
                [{ count: BigInt(1) }],
                0,
                0,
            ]);
        (queueRedisPrimary.scan as jest.Mock)
            .mockResolvedValueOnce(["0", []])
            .mockResolvedValueOnce(["0", []]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.error).toHaveBeenCalledWith(
            "Failed to send completion notification:",
            expect.any(Error),
        );
    });

    it("logs and exits when completion progress snapshot cannot be read", async () => {
        const { claimRedisPrimary, prisma, getFeatures, logger } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(async () => []);
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockRejectedValueOnce(new Error("progress read failed"));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.warn).toHaveBeenCalledWith(
            "Failed to read completion progress snapshot; skipping completion-specific post-processing for this cycle:",
            expect.any(Error),
        );
    });

    it("skips duplicate completion notifications when already marked sent", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            queueRedisPrimary,
            enrichmentStateService,
            notificationService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(async () => []);
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                1,
                1,
                0,
                0,
                0,
                [{ count: BigInt(1) }],
                0,
                0,
            ]);
        (queueRedisPrimary.scan as jest.Mock)
            .mockResolvedValueOnce(["0", []])
            .mockResolvedValueOnce(["0", []]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: true });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(notificationService.notifySystem).not.toHaveBeenCalled();
        expect(logger.debug).toHaveBeenCalledWith(
            "Completion notification already sent, skipping",
        );
    });

    it("records system failures on repeated cycle errors", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            enrichmentFailureService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValue("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        (enrichmentStateService.updateState as jest.Mock).mockImplementation(
            async (payload: any) => {
                if (payload?.status === "running") {
                    throw new Error("state update failed");
                }
                return undefined;
            },
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");

        for (let i = 0; i < 6; i += 1) {
            await enrichment.runFullEnrichment();
        }

        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledTimes(5);
        expect(logger.error).toHaveBeenCalledWith(
            "Cycle error:",
            expect.any(Error),
        );
    });

    it("returns early when enrichment state indicates paused", async () => {
        const { claimRedisPrimary, enrichmentStateService } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        (enrichmentStateService.getState as jest.Mock).mockResolvedValueOnce({
            status: "paused",
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.triggerEnrichmentNow();

        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
    });

    it("executes the interval callback cycle after startup", async () => {
        jest.useFakeTimers();
        const setIntervalSpy = jest.spyOn(global, "setInterval");
        const { claimRedisPrimary } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValue(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.startUnifiedEnrichmentWorker();

        const interval = setIntervalSpy.mock.results.at(-1)?.value;
        expect(interval.hasRef()).toBe(false);

        await jest.advanceTimersByTimeAsync(10_000);
        expect(
            (claimRedisPrimary.set as jest.Mock).mock.calls.length,
        ).toBeGreaterThan(1);

        await enrichment.stopUnifiedEnrichmentWorker();
        setIntervalSpy.mockRestore();
    });

    it("warns when post-batch progress read/update fails after work was processed", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichSimilarArtist,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "artist-2", name: "Artist Two", mbid: "mbid-2" },
        ]);
        (prisma.track.findMany as jest.Mock).mockImplementation(async () => []);
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockRejectedValueOnce(new Error("post-batch progress failed"))
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ]);
        (enrichSimilarArtist as jest.Mock).mockResolvedValueOnce(undefined);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.warn).toHaveBeenCalledWith(
            "Failed to read/update enrichment progress after processing batch; continuing cycle:",
            expect.any(Error),
        );
    });

    it.each(["core", "full"] as const)(
        "leaves %s mix cleanup retryable after a failed scan",
        async (stage) => {
            const { queueRedisPrimary, enrichmentStateService, logger } =
                setupUnifiedEnrichmentMocks();
            const { clearCompletedMixes } =
                await import("../enrichmentCompletion");
            queueRedisPrimary.scan.mockRejectedValueOnce(
                new Error("ECONNRESET private-command"),
            );
            await clearCompletedMixes(
                stage,
                jest.fn().mockReturnValue(queueRedisPrimary),
            );
            expect(queueRedisPrimary.scan).toHaveBeenCalledWith(
                "0",
                "MATCH",
                "mixes:*",
                "COUNT",
                250,
            );
            expect(queueRedisPrimary.keys).not.toHaveBeenCalled();
            expect(enrichmentStateService.updateState).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith(
                "Failed to clear mix cache",
                { stage, reason: "ECONNRESET" },
            );
        },
    );

    it("leaves mix cleanup pending when the queue has closed", async () => {
        const { enrichmentStateService, logger } =
            setupUnifiedEnrichmentMocks();
        const { clearCompletedMixes } = await import("../enrichmentCompletion");
        await clearCompletedMixes("core", () => null);
        expect(enrichmentStateService.updateState).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
    });

    it("retries progress reads on unknown prisma engine-empty errors", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        (prisma.$transaction as jest.Mock)
            .mockRejectedValueOnce(
                new Prisma.PrismaClientUnknownRequestError(
                    "Response from the Engine was empty",
                ),
            )
            .mockImplementation(async (queries: Array<Promise<unknown>>) =>
                Promise.all(queries),
            );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const progress = await enrichment.getEnrichmentProgress();

        expect(progress.trackTags.total).toBe(10);
        expect(prisma.$connect).toHaveBeenCalled();
    });

    it("warns when cycle claim release fails after a successful run", async () => {
        const { claimRedisPrimary, logger } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        (claimRedisPrimary.eval as jest.Mock).mockRejectedValueOnce(
            new Error("release failed"),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.triggerEnrichmentNow();

        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "Failed to release claim for immediate enrichment cycle",
            ),
            expect.any(Error),
        );
    });

    it("logs when recording a system failure entry also fails", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            enrichmentFailureService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (enrichmentStateService.updateState as jest.Mock).mockImplementation(
            async (payload: any) => {
                if (payload?.status === "running") {
                    throw new Error("state update failed");
                }
                return undefined;
            },
        );
        (
            enrichmentFailureService.recordFailure as jest.Mock
        ).mockRejectedValueOnce(new Error("record failure insert failed"));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.error).toHaveBeenCalledWith(
            "Failed to record failure:",
            expect.any(Error),
        );
    });

    it("logs podcast refresh failures and continues the cycle", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            refreshPodcastFeed,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.podcast.count as jest.Mock).mockResolvedValueOnce(1);
        (prisma.podcast.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "podcast-bad", title: "Broken Podcast" },
        ]);
        (refreshPodcastFeed as jest.Mock).mockRejectedValueOnce(
            new Error("feed timeout"),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.error).toHaveBeenCalledWith(
            "   [Podcast] Failed to refresh Broken Podcast:",
            expect.any(Error),
        );
    });

    it("warns and skips the vibe phase after two unavailable audio queue reads", async () => {
        const { queueRedisPrimary, queueRedisRecovery, logger, getFeatures } =
            setupUnifiedEnrichmentMocks();
        getFeatures.mockResolvedValue({ vibeEmbeddings: true });
        queueRedisPrimary.llen.mockRejectedValueOnce(new Error("ETIMEDOUT"));
        queueRedisRecovery.llen.mockRejectedValueOnce(new Error("ETIMEDOUT"));
        const { __unifiedEnrichmentTestables: worker } =
            await import("../unifiedEnrichment");
        expect(await worker.executeVibePhase()).toBe(0);
        expect(queueRedisPrimary.llen).toHaveBeenCalledTimes(1);
        expect(queueRedisRecovery.llen).toHaveBeenCalledTimes(1);
        expect(queueRedisRecovery.mget).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("skipping vibe phase"),
            { reason: "ETIMEDOUT" },
        );
    });

    it("handles mood backfill failure on full completion by resetting in-progress state", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            queueRedisPrimary,
            enrichmentStateService,
            moodBucketService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.$transaction as jest.Mock)
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "pending", _count: 1 }],
                1,
                0,
                0,
                1,
                0,
                0,
                [{ count: BigInt(0) }],
                0,
                0,
            ])
            .mockResolvedValueOnce([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                1,
                1,
                0,
                0,
                0,
                [{ count: BigInt(1) }],
                0,
                0,
            ]);
        (
            moodBucketService.backfillAllTracks as jest.Mock
        ).mockRejectedValueOnce(new Error("backfill failed"));
        (queueRedisPrimary.scan as jest.Mock)
            .mockResolvedValueOnce(["0", []])
            .mockResolvedValueOnce(["0", []]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: true,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: true });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.error).toHaveBeenCalledWith(
            "Automatic mood bucket backfill failed (will retry on next fully-complete cycle):",
            expect.any(Error),
        );
        expect(enrichmentStateService.updateState).toHaveBeenCalledWith({
            moodBucketBackfillInProgress: false,
        });
    });

    it.each(["knows no such song", "refuses the key"])(
        "marks tracks as _not_found when Last.fm %s",
        async (answer) => {
            const { claimRedisPrimary, prisma, getFeatures, lastFmService } =
                setupUnifiedEnrichmentMocks();
            (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
            getFeatures.mockResolvedValue({ vibeEmbeddings: false });
            (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
            (prisma.track.findMany as jest.Mock).mockImplementation(
                async (query?: any) => {
                    if (query?.include?.album) {
                        return [
                            {
                                id: "track-not-found",
                                title: "Track Not Found",
                                album: { artist: { name: "Artist Not Found" } },
                            },
                        ];
                    }
                    return [];
                },
            );

            if (answer === "refuses the key") {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const {
                    LastFmAccessError,
                } = require("../../services/lastfmAccess");
                (lastFmService.getTrackInfo as jest.Mock).mockRejectedValue(
                    new LastFmAccessError("refused"),
                );
            }

            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const enrichment = require("../unifiedEnrichment");
            await enrichment.runFullEnrichment();

            expect(prisma.track.update).toHaveBeenCalledWith({
                where: { id: "track-not-found" },
                data: { lastfmTags: ["_not_found"] },
            });
        },
    );

    it("logs audio cleanup details, records success, and short-circuits on open circuit", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            audioAnalysisCleanupService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        let completedCount = 0;
        (prisma.track.count as jest.Mock).mockImplementation(
            async (args?: { where?: any }) => {
                const where = args?.where;
                if (!where) return 1;
                if (where.AND) return 1;
                if (where.analysisStatus === "completed") {
                    completedCount += 1;
                    return completedCount;
                }
                if (where.analysisStatus === "pending") return 0;
                if (where.analysisStatus === "processing") return 0;
                if (where.analysisStatus === "failed") return 0;
                if (where.vibeAnalysisStatus === "processing") return 0;
                return 0;
            },
        );
        (
            audioAnalysisCleanupService.cleanupStaleProcessing as jest.Mock
        ).mockResolvedValue({
            reset: 1,
            permanentlyFailed: 1,
            recovered: 0,
        });
        (
            audioAnalysisCleanupService.isCircuitOpen as jest.Mock
        ).mockReturnValue(true);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.runFullEnrichment();

        expect(logger.debug).toHaveBeenCalledWith(
            "Audio analysis cleanup: 1 reset, 1 permanently failed, 0 recovered",
        );
        expect(audioAnalysisCleanupService.recordSuccess).toHaveBeenCalledTimes(
            1,
        );
        expect(logger.warn).toHaveBeenCalledWith(
            "Audio analysis circuit breaker OPEN - skipping queue",
        );
        expect(result.audioQueued).toBe(0);
    });
});

describe("enrichment queues and controls", () => {
    it.each([true, false])(
        "respects the vibe retry delay with a reconnected client (%s)",
        async (reconnect) => {
            const { prisma, queueRedisPrimary, queueRedisRecovery } =
                setupUnifiedEnrichmentMocks();
            (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
                { id: "b", filePath: "b.flac" },
            ]);
            if (reconnect)
                queueRedisPrimary.mget.mockRejectedValueOnce(
                    new Error("Command timed out"),
                );
            const reader = reconnect ? queueRedisRecovery : queueRedisPrimary;
            (reader.mget as jest.Mock).mockResolvedValueOnce([
                String(Date.now() + 60_000),
            ]);
            const worker = await import("../unifiedEnrichment");
            expect(await worker.reRunVibeEmbeddingsOnly()).toBe(0);
            expect(reader.mget).toHaveBeenCalledWith(
                "soundspan:vibe-retry-after:v1:b",
            );
            expect(queueRedisPrimary.eval).not.toHaveBeenCalled();
            expect(queueRedisRecovery.eval).not.toHaveBeenCalled();
        },
    );

    it("rejects after two failed retry reads without admitting work", async () => {
        const { prisma, queueRedisPrimary, queueRedisRecovery } =
            setupUnifiedEnrichmentMocks();
        (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "b", filePath: "b.flac" },
        ]);
        queueRedisPrimary.mget.mockRejectedValueOnce(
            new Error("Command timed out"),
        );
        queueRedisRecovery.mget.mockRejectedValueOnce(
            new Error("ECONNRESET private-metadata"),
        );
        const worker = await import("../unifiedEnrichment");
        await expect(worker.reRunVibeEmbeddingsOnly()).rejects.toThrow(
            /^Unable to read vibe retry state$/,
        );
        expect(queueRedisRecovery.mget).toHaveBeenCalledTimes(1);
        expect(queueRedisRecovery.disconnect).toHaveBeenCalledTimes(1);
        expect(queueRedisRecovery.eval).not.toHaveBeenCalled();
    });

    it("logs vibe cleanup reset counts and queued embeddings", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            vibeAnalysisCleanupService,
            queueRedisPrimary,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: true });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.count as jest.Mock).mockImplementation(
            async (args?: { where?: any }) => {
                const where = args?.where;
                if (!where) return 1;
                if (where.AND) return 1;
                if (where.analysisStatus === "completed") return 1;
                if (where.analysisStatus === "pending") return 0;
                if (where.analysisStatus === "processing") return 0;
                if (where.analysisStatus === "failed") return 0;
                if (where.vibeAnalysisStatus === "processing") return 0;
                return 0;
            },
        );
        (
            vibeAnalysisCleanupService.cleanupStaleProcessing as jest.Mock
        ).mockResolvedValue({ reset: 2 });
        (prisma.$queryRaw as jest.Mock)
            .mockResolvedValueOnce([{ count: BigInt(0) }])
            .mockResolvedValueOnce([{ count: BigInt(0) }])
            .mockResolvedValueOnce([{ count: BigInt(0) }])
            .mockResolvedValueOnce([{ count: BigInt(1) }]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) =>
                query?.where?.OR?.some(
                    (candidate: any) =>
                        candidate.embeddings?.none?.spaceId === "space-active",
                )
                    ? [
                          {
                              id: "track-vibe-ok",
                              filePath: "/music/track-vibe-ok.flac",
                              vibeAnalysisStatus: null,
                          },
                      ]
                    : [],
        );
        (queueRedisPrimary.llen as jest.Mock).mockResolvedValue(0);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.debug).toHaveBeenCalledWith(
            "Cleaned up 2 stale vibe processing entries",
        );
        expect(logger.debug).toHaveBeenCalledWith(
            "Queued 1 tracks for vibe embedding",
        );
    });

    it("queues vibe work while audio analysis is active below the high-water mark", async () => {
        const {
            prisma,
            getFeatures,
            vibeAnalysisCleanupService,
            queueRedisPrimary,
        } = setupUnifiedEnrichmentMocks();
        getFeatures.mockResolvedValue({ vibeEmbeddings: true });
        (prisma.track.count as jest.Mock).mockResolvedValue(3);
        (queueRedisPrimary.llen as jest.Mock).mockResolvedValue(7);
        (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "track-vibe-concurrent",
                filePath: "/music/track-vibe-concurrent.flac",
                vibeAnalysisStatus: null,
            },
        ]);
        (
            vibeAnalysisCleanupService.cleanupStaleProcessing as jest.Mock
        ).mockResolvedValue({ reset: 1 });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await expect(
            enrichment.__unifiedEnrichmentTestables.executeVibePhase(),
        ).resolves.toBe(1);

        expect(
            vibeAnalysisCleanupService.cleanupStaleProcessing,
        ).toHaveBeenCalledTimes(1);
        expect(prisma.track.findMany).toHaveBeenCalledTimes(1);
        expect(queueRedisPrimary.rpush).toHaveBeenCalledWith(
            "audio:clap:queue",
            expect.stringContaining("track-vibe-concurrent"),
        );
    });

    it("skips vibe queueing above the audio queue high-water mark", async () => {
        const { prisma, getFeatures, queueRedisPrimary, logger } =
            setupUnifiedEnrichmentMocks();
        getFeatures.mockResolvedValue({ vibeEmbeddings: true });
        (prisma.track.count as jest.Mock).mockResolvedValue(0);
        (queueRedisPrimary.llen as jest.Mock).mockResolvedValue(501);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await expect(
            enrichment.__unifiedEnrichmentTestables.executeVibePhase(),
        ).resolves.toBe(0);

        expect(prisma.track.findMany).not.toHaveBeenCalled();
        expect(logger.debug).toHaveBeenCalledWith(
            "Skipping vibe phase - audio queue high-water mark exceeded (501 queued, limit 500)",
        );
    });

    it("retries enrichment progress reads on rust panic prisma errors", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        (prisma.$transaction as jest.Mock)
            .mockRejectedValueOnce(
                new Prisma.PrismaClientRustPanicError("panic in query engine"),
            )
            .mockImplementation(async (queries: Array<Promise<unknown>>) =>
                Promise.all(queries),
            );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const progress = await enrichment.getEnrichmentProgress();

        expect(progress.trackTags.total).toBe(10);
        expect(prisma.$connect).toHaveBeenCalledTimes(1);
    });

    it("warns and continues when cycle start progress snapshot fails", async () => {
        const { claimRedisPrimary, prisma, getFeatures, logger } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.$transaction as jest.Mock)
            .mockRejectedValueOnce(new Error("starting progress unavailable"))
            .mockImplementation(async (queries: Array<Promise<unknown>>) =>
                Promise.all(queries),
            );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(logger.warn).toHaveBeenCalledWith(
            "Failed to read starting progress, defaulting to notification-safe mode:",
            expect.any(Error),
        );
    });
});

describe("enrichment phase controls and completion", () => {
    it("keeps a later resume delivered before the stop reply", async () => {
        const { controlSubscriber, enrichmentStateService: state } =
            setupUnifiedEnrichmentMocks();
        const worker = await import("../unifiedEnrichment");
        const runtime = worker.__unifiedEnrichmentTestables;
        await worker.startUnifiedEnrichmentWorker();
        try {
            const message = controlSubscriber.on.mock.calls.find(
                ([event]) => event === "message",
            )?.[1];
            state.getState.mockResolvedValueOnce({ status: "stopping" });
            state.acknowledgeStop.mockImplementationOnce(async () => {
                message("enrichment:control", "resume");
                return true;
            });
            await runtime.runEnrichmentCycle(false);
            expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
            expect(runtime.__getRuntimeStateForTests().isPaused).toBe(false);
        } finally {
            await worker.stopUnifiedEnrichmentWorker();
        }
    });

    it("yields to a replacement cycle while acknowledging a stored stop", async () => {
        const { enrichmentStateService: state, enrichmentFailureService } =
            setupUnifiedEnrichmentMocks();
        const { EnrichmentConflict } =
            await import("../../services/enrichmentCommit");
        const { __unifiedEnrichmentTestables: worker } =
            await import("../unifiedEnrichment");
        state.getState.mockResolvedValueOnce({ status: "stopping" });
        state.acknowledgeStop.mockRejectedValueOnce(new EnrichmentConflict());
        await worker.runEnrichmentCycle(false);
        expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
        expect(state.updateState).not.toHaveBeenCalled();
        expect(enrichmentFailureService.recordFailure).not.toHaveBeenCalled();
        expect(worker.__getRuntimeStateForTests().isPaused).toBe(false);
    });

    it.each(["artists", "tracks", "podcasts", "audio"])(
        "holds a stored stop at %s across the next scheduled cycle",
        async (phase) => {
            const { prisma, enrichmentStateService: state } =
                setupUnifiedEnrichmentMocks({
                    configFeatures: { audioAnalysis: false },
                });
            const { EnrichmentConflict } =
                await import("../../services/enrichmentCommit");
            const { __unifiedEnrichmentTestables: worker } =
                await import("../unifiedEnrichment");
            (state.updateState as jest.Mock).mockImplementation(
                async (update: { currentPhase?: string }) => {
                    if (update.currentPhase === phase)
                        throw new EnrichmentConflict();
                },
            );
            state.acknowledgeStop.mockResolvedValueOnce(true);
            await worker.runEnrichmentCycle(true);
            expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
            worker.__setRuntimeStateForTests({ lastRunTime: 0 });
            prisma.artist.findMany.mockClear();
            state.updateState.mockClear();
            await worker.runEnrichmentCycle(false);
            expect(state.updateState).not.toHaveBeenCalled();
            expect(prisma.artist.findMany).not.toHaveBeenCalled();
        },
    );

    it("retains a concurrent pause when a stop acknowledgment loses its race", async () => {
        const { enrichmentStateService: state } = setupUnifiedEnrichmentMocks();
        const { __unifiedEnrichmentTestables: worker } =
            await import("../unifiedEnrichment");
        state.getState.mockResolvedValueOnce({ status: "stopping" });
        state.acknowledgeStop.mockImplementationOnce(async () => {
            worker.__setRuntimeStateForTests({ isPaused: true });
            return false;
        });
        await worker.runEnrichmentCycle(false);
        await worker.runEnrichmentCycle(false);
        expect(state.updateState).not.toHaveBeenCalled();
        expect(worker.__getRuntimeStateForTests().isPaused).toBe(true);
    });

    it("settles a competing stop before any phase work without recording a system error", async () => {
        const {
            claimRedisPrimary: claim,
            enrichmentStateService: state,
            enrichmentFailureService: failures,
            prisma,
        } = setupUnifiedEnrichmentMocks();
        (claim.set as jest.Mock).mockResolvedValueOnce("OK");
        const { EnrichmentConflict } =
            await import("../../services/enrichmentCommit");
        state.updateState.mockRejectedValueOnce(new EnrichmentConflict());
        state.acknowledgeStop.mockResolvedValueOnce(true);
        const worker = await import("../unifiedEnrichment");
        await expect(worker.triggerEnrichmentNow()).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });
        expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
        expect(prisma.artist.findMany).not.toHaveBeenCalled();
        expect(failures.recordFailure).not.toHaveBeenCalled();
        expect(claim.eval).toHaveBeenCalledTimes(1);
    });

    it("leaves a conflicting pause in place without starting the next phase", async () => {
        const {
            claimRedisPrimary: claim,
            enrichmentStateService: state,
            enrichmentFailureService: failures,
            prisma,
        } = setupUnifiedEnrichmentMocks();
        (claim.set as jest.Mock).mockResolvedValueOnce("OK");
        const { EnrichmentConflict } =
            await import("../../services/enrichmentCommit");
        state.updateState.mockRejectedValueOnce(new EnrichmentConflict());
        state.acknowledgeStop.mockResolvedValueOnce(false);
        const worker = await import("../unifiedEnrichment");
        await worker.triggerEnrichmentNow();
        expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
        expect(state.updateState).toHaveBeenCalledTimes(1);
        expect(prisma.artist.findMany).not.toHaveBeenCalled();
        expect(failures.recordFailure).not.toHaveBeenCalled();
    });

    it("acknowledges a stop received between claims while the worker is paused", async () => {
        jest.useFakeTimers();
        const {
            controlSubscriber,
            claimRedisPrimary: claim,
            enrichmentStateService: state,
            prisma,
        } = setupUnifiedEnrichmentMocks();
        (claim.set as jest.Mock)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce("OK");
        state.acknowledgeStop.mockResolvedValueOnce(true);
        const worker = await import("../unifiedEnrichment");
        await worker.startUnifiedEnrichmentWorker();
        try {
            const handler = controlSubscriber.on.mock.calls.find(
                ([event]) => event === "message",
            )?.[1];
            handler("enrichment:control", "stop");
            await jest.advanceTimersByTimeAsync(10_000);
            expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
            expect(prisma.artist.findMany).not.toHaveBeenCalled();
        } finally {
            await worker.stopUnifiedEnrichmentWorker();
        }
    });

    it.each([true, false])(
        "accepts a winning control when setting idle with full run %s",
        async (full) => {
            const {
                prisma,
                enrichmentStateService: state,
                moodBucketService,
                enrichmentFailureService,
            } = setupUnifiedEnrichmentMocks({
                configFeatures: { audioAnalysis: false },
            });
            const { EnrichmentConflict } =
                await import("../../services/enrichmentCommit");
            const { __unifiedEnrichmentTestables: worker } =
                await import("../unifiedEnrichment");
            (prisma.$transaction as jest.Mock).mockResolvedValue([
                [{ enrichmentStatus: "completed", _count: 1 }],
                1,
                [{ count: 1n }],
                1,
                1,
                0,
                0,
                0,
                [{ count: 1n }],
                0,
                0,
            ]);
            const active = {
                status: "running",
                pendingMoodBucketBackfill: full,
            };
            state.getState.mockResolvedValue(active);
            (state.updateState as jest.Mock).mockImplementation(
                async (update: { status?: string }) => {
                    if (update.status === "idle")
                        throw new EnrichmentConflict();
                },
            );
            state.acknowledgeStop.mockResolvedValueOnce(full);
            await worker.runEnrichmentCycle(full);
            expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
            expect(moodBucketService.backfillAllTracks).not.toHaveBeenCalled();
            expect(
                enrichmentFailureService.recordFailure,
            ).not.toHaveBeenCalled();
            expect(prisma.user.findMany).not.toHaveBeenCalled();
            if (!full) expect(prisma.artist.findMany).not.toHaveBeenCalled();
            if (full) {
                worker.__setRuntimeStateForTests({ lastRunTime: 0 });
                state.updateState.mockClear();
                await worker.runEnrichmentCycle(false);
                expect(state.updateState).not.toHaveBeenCalled();
            }
        },
    );

    it("acknowledges a stored stop that arrived without a local message before admission", async () => {
        const { prisma, enrichmentStateService: state } =
            setupUnifiedEnrichmentMocks();
        state.getState.mockResolvedValue({ status: "stopping" });
        state.acknowledgeStop.mockResolvedValueOnce(true);
        const { __unifiedEnrichmentTestables: worker } =
            await import("../unifiedEnrichment");
        await worker.runEnrichmentCycle(false);
        expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
        expect(state.updateState).not.toHaveBeenCalled();
        expect(prisma.artist.findMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("skips the executor when a pause is delivered as the phase starts", async () => {
        const { prisma, enrichmentStateService: state } =
            setupUnifiedEnrichmentMocks();
        const { __unifiedEnrichmentTestables: worker } =
            await import("../unifiedEnrichment");
        state.updateState.mockImplementationOnce(async () => {
            worker.__setRuntimeStateForTests({ isPaused: true });
            return undefined;
        });
        await worker.runEnrichmentCycle(true);
        expect(state.updateState).toHaveBeenCalledTimes(1);
        expect(prisma.artist.findMany).not.toHaveBeenCalled();
    });

    it("halts a cycle after stop+resume when stopping flag is still set", async () => {
        const { controlSubscriber, claimRedisPrimary, enrichmentStateService } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock)
            .mockResolvedValueOnce(null) // startup cycle claim
            .mockResolvedValueOnce("OK"); // trigger cycle claim

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.startUnifiedEnrichmentWorker();

        const messageHandler = (
            controlSubscriber.on as jest.Mock
        ).mock.calls.find((call: any[]) => call[0] === "message")?.[1];
        expect(messageHandler).toBeTruthy();

        messageHandler("enrichment:control", "stop");
        messageHandler("enrichment:control", "resume");
        const result = await enrichment.triggerEnrichmentNow();

        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
        expect(enrichmentStateService.acknowledgeStop).toHaveBeenCalledTimes(1);

        await enrichment.stopUnifiedEnrichmentWorker();
    });

    it("triggers system-failure circuit-breaker suppression after repeated cycle errors", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            enrichmentFailureService,
            logger,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValue("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        (enrichmentStateService.updateState as jest.Mock).mockImplementation(
            async (payload: any) => {
                if (payload?.status === "running") {
                    throw new Error("state update failed");
                }
                return undefined;
            },
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        for (let i = 0; i < 25; i += 1) {
            await enrichment.runFullEnrichment();
        }

        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledTimes(5);
        expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining("Circuit breaker triggered -"),
        );
    });

    it("returns zero when vibe rerun finds no missing embedding candidates", async () => {
        const { prisma, getFeatures } = setupUnifiedEnrichmentMocks();
        getFeatures.mockResolvedValueOnce({ vibeEmbeddings: true });
        (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const queued = await enrichment.reRunVibeEmbeddingsOnly();

        expect(queued).toBe(0);
    });

    it("waits for active-cycle stop and warns when max wait is exceeded", async () => {
        jest.useFakeTimers();
        const { logger } = setupUnifiedEnrichmentMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isRunning: true,
        });

        const waitPromise =
            enrichment.__unifiedEnrichmentTestables.waitForActiveCycleToStop(1);
        await jest.advanceTimersByTimeAsync(200);
        await waitPromise;

        expect(logger.warn).toHaveBeenCalledWith(
            "Stop wait exceeded 1ms while a cycle was still running; proceeding with teardown",
        );
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isRunning: false,
        });
    });

    it("short-circuits runEnrichmentCycle when already running or inside min interval", async () => {
        setupUnifiedEnrichmentMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: false,
            isRunning: true,
            immediateEnrichmentRequested: false,
            isStopping: false,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });

        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isRunning: false,
            lastRunTime: Date.now(),
            immediateEnrichmentRequested: false,
        });
        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });
    });

    it("keeps state idle when runEnrichmentCycle starts already fully complete", async () => {
        const { prisma, enrichmentStateService } =
            setupUnifiedEnrichmentMocks();
        (prisma.artist.groupBy as jest.Mock).mockResolvedValueOnce([
            { enrichmentStatus: "completed", _count: 3 },
        ]);
        (prisma.track.count as jest.Mock).mockImplementation(
            async (args?: any) => {
                const where = args?.where;
                if (!where) return 10;
                if (where.AND) return 10;
                if (where.analysisStatus === "completed") return 10;
                if (where.analysisStatus === "pending") return 0;
                if (where.analysisStatus === "processing") return 0;
                if (where.analysisStatus === "failed") return 0;
                if (where.vibeAnalysisStatus === "processing") return 0;
                return 0;
            },
        );
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([
            { count: BigInt(8) },
        ]);
        (prisma.enrichmentFailure.count as jest.Mock).mockResolvedValue(0);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: false,
            isRunning: false,
            immediateEnrichmentRequested: false,
            isStopping: false,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });

        expect(enrichmentStateService.updateState).not.toHaveBeenCalledWith(
            expect.objectContaining({ status: "running" }),
        );
        expect(enrichmentStateService.updateState).not.toHaveBeenCalledWith(
            expect.objectContaining({ currentPhase: "artists" }),
        );
        expect(enrichmentStateService.updateState).not.toHaveBeenCalledWith(
            expect.objectContaining({ currentPhase: "tracks" }),
        );
        expect(enrichmentStateService.updateState).not.toHaveBeenCalledWith(
            expect.objectContaining({ currentPhase: "audio" }),
        );
        expect(enrichmentStateService.updateState).not.toHaveBeenCalledWith(
            expect.objectContaining({ currentPhase: "vibe" }),
        );
        expect(enrichmentStateService.updateState).not.toHaveBeenCalledWith(
            expect.objectContaining({ currentPhase: "podcasts" }),
        );
    });

    it("returns partial results when runEnrichmentCycle halts after track, audio, and vibe phases", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        (prisma.artist.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (args?: any) => {
                if (args?.where?.OR) {
                    enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests(
                        {
                            isPaused: true,
                        },
                    );
                    return [];
                }
                return [];
            },
        );
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: false,
            isRunning: false,
            immediateEnrichmentRequested: false,
            isStopping: false,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });

        // Halt after audio executor
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (args?: any) => {
                if (args?.where?.analysisStatus === "pending") {
                    enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests(
                        {
                            isPaused: true,
                        },
                    );
                }
                return [];
            },
        );
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: false,
            isRunning: false,
            immediateEnrichmentRequested: false,
            isStopping: false,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });

        // Halt after vibe executor
        (prisma.track.count as jest.Mock).mockImplementation(
            async (args?: any) => {
                if (args?.where?.analysisStatus === "processing") {
                    return 0;
                }
                if (args?.where?.analysisStatus === "completed") {
                    return 0;
                }
                return 0;
            },
        );
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.$queryRaw as jest.Mock).mockImplementation(async () => {
            enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
                isPaused: true,
            });
            return [];
        });
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: false,
            isRunning: false,
            immediateEnrichmentRequested: false,
            isStopping: false,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });
    });

    it.each([
        ["pause", false],
        ["stop", false],
        ["pause", true],
        ["stop", true],
    ] as const)(
        "skips completion work after podcast %s with complete=%s",
        async (control, complete) => {
            const {
                prisma,
                enrichmentStateService: state,
                moodBucketService,
                getFeatures,
                queueRedisPrimary,
            } = setupUnifiedEnrichmentMocks({
                configFeatures: { audioAnalysis: false },
            });
            getFeatures.mockResolvedValue({ vibeEmbeddings: false });
            if (complete) {
                (prisma.$transaction as jest.Mock).mockResolvedValue([
                    [{ enrichmentStatus: "completed", _count: 1 }],
                    1,
                    [{ count: 1n }],
                    1,
                    1,
                    0,
                    0,
                    0,
                    [{ count: 1n }],
                    0,
                    0,
                ]);
            }
            const active = {
                status: "running",
                pendingMoodBucketBackfill: true,
            };
            state.getState.mockResolvedValue(active);
            const { __unifiedEnrichmentTestables: runtime } =
                await import("../unifiedEnrichment");
            prisma.podcast.count.mockImplementationOnce(async () => {
                runtime.__setRuntimeStateForTests({
                    isPaused: true,
                    isStopping: control === "stop",
                });
                state.updateState.mockClear();
                return 0;
            });
            const result = await runtime.runEnrichmentCycle(true);
            expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
            expect(prisma.podcast.count).toHaveBeenCalledTimes(1);
            expect(moodBucketService.backfillAllTracks).not.toHaveBeenCalled();
            expect(prisma.user.findMany).not.toHaveBeenCalled();
            expect(queueRedisPrimary.scan).not.toHaveBeenCalled();
            expect(state.updateState).not.toHaveBeenCalledWith(
                expect.objectContaining({ status: "running" }),
            );
            if (control === "pause")
                expect(state.updateState).not.toHaveBeenCalled();
        },
    );

    it("keeps the completed phase counts when another claim is denied during podcasts", async () => {
        const { prisma, enrichmentStateService: state } =
            setupUnifiedEnrichmentMocks({
                configFeatures: { audioAnalysis: false },
            });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "a", name: "One", mbid: "a-1" },
        ]);
        const worker = await import("../unifiedEnrichment");
        prisma.podcast.count.mockImplementationOnce(async () => {
            await worker.triggerEnrichmentNow();
            return 0;
        });
        const result =
            await worker.__unifiedEnrichmentTestables.runEnrichmentCycle(true);
        expect(result.artists).toBe(1);
        expect(state.updateState).toHaveBeenCalledWith(
            expect.objectContaining({ completionNotificationSent: false }),
        );
    });

    it("preserves a pause received during the starting progress read", async () => {
        const { prisma, enrichmentStateService: state } =
            setupUnifiedEnrichmentMocks({
                configFeatures: { audioAnalysis: false },
            });
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            1,
            [{ count: 1n }],
            1,
            1,
            0,
            0,
            0,
            [{ count: 1n }],
            0,
            0,
        ]);
        state.getState
            .mockResolvedValueOnce({ status: "running" })
            .mockResolvedValue({ status: "paused" });
        const { __unifiedEnrichmentTestables: worker } =
            await import("../unifiedEnrichment");
        await worker.runEnrichmentCycle(false);
        expect(state.updateState).not.toHaveBeenCalled();
        expect(prisma.artist.findMany).not.toHaveBeenCalled();
    });

    it.each(["pause", "stop"])(
        "skips completion after %s arrives during the final progress read",
        async (control) => {
            const {
                prisma,
                enrichmentStateService: state,
                moodBucketService,
            } = setupUnifiedEnrichmentMocks({
                configFeatures: { audioAnalysis: false },
            });
            const { __unifiedEnrichmentTestables: runtime } =
                await import("../unifiedEnrichment");
            const active = {
                status: "running",
                pendingMoodBucketBackfill: true,
            };
            state.getState.mockResolvedValue(active);
            (prisma.$transaction as jest.Mock)
                .mockImplementationOnce(async (ops: Promise<unknown>[]) =>
                    Promise.all(ops),
                )
                .mockImplementationOnce(async () => {
                    runtime.__setRuntimeStateForTests({
                        isPaused: true,
                        isStopping: control === "stop",
                    });
                    state.updateState.mockClear();
                    return [
                        [{ enrichmentStatus: "completed", _count: 1 }],
                        1,
                        [{ count: 1n }],
                        1,
                        1,
                        0,
                        0,
                        0,
                        [{ count: 1n }],
                        0,
                        0,
                    ];
                });
            await runtime.runEnrichmentCycle(true);
            expect(prisma.$transaction).toHaveBeenCalledTimes(2);
            expect(moodBucketService.backfillAllTracks).not.toHaveBeenCalled();
            expect(prisma.user.findMany).not.toHaveBeenCalled();
            if (control === "pause")
                expect(state.updateState).not.toHaveBeenCalled();
        },
    );

    it.each(["pause", "stop"])(
        "honors %s while awaiting admission to a cycle",
        async (control) => {
            const { prisma, enrichmentStateService: state } =
                setupUnifiedEnrichmentMocks();
            const { __unifiedEnrichmentTestables: runtime } =
                await import("../unifiedEnrichment");
            state.getState.mockImplementationOnce(async () => {
                runtime.__setRuntimeStateForTests({
                    isPaused: true,
                    isStopping: control === "stop",
                });
                return { status: "running" };
            });
            await runtime.runEnrichmentCycle(false);
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(prisma.artist.findMany).not.toHaveBeenCalled();
            expect(state.updateState).not.toHaveBeenCalled();
            expect(runtime.__getRuntimeStateForTests().isRunning).toBe(false);
        },
    );

    it.each([true, false])(
        "holds a stop during the starting progress read with local delivery %s",
        async (delivered) => {
            const { prisma, enrichmentStateService: state } =
                setupUnifiedEnrichmentMocks({
                    configFeatures: { audioAnalysis: false },
                });
            const { __unifiedEnrichmentTestables: worker } =
                await import("../unifiedEnrichment");
            state.getState
                .mockResolvedValueOnce({ status: "running" })
                .mockResolvedValueOnce({ status: "stopping" });
            state.acknowledgeStop.mockResolvedValueOnce(true);
            (prisma.$transaction as jest.Mock).mockImplementationOnce(
                async () => {
                    if (delivered)
                        worker.__setRuntimeStateForTests({
                            isPaused: true,
                            isStopping: true,
                        });
                    return [
                        [{ enrichmentStatus: "completed", _count: 1 }],
                        1,
                        [{ count: 1n }],
                        1,
                        1,
                        0,
                        0,
                        0,
                        [{ count: 1n }],
                        0,
                        0,
                    ];
                },
            );
            await worker.runEnrichmentCycle(false);
            worker.__setRuntimeStateForTests({ lastRunTime: 0 });
            await worker.runEnrichmentCycle(false);
            expect(prisma.artist.findMany).not.toHaveBeenCalled();
            expect(state.acknowledgeStop).toHaveBeenCalledTimes(1);
            expect(state.updateState).not.toHaveBeenCalled();
            expect(worker.__getRuntimeStateForTests().isStopping).toBe(false);
        },
    );

    it("guards paused artist and track batch workers before processing loop bodies", async () => {
        const { prisma } = setupUnifiedEnrichmentMocks();
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "artist-paused",
                name: "Paused Artist",
                mbid: "artist-paused-mbid",
            },
        ]);
        (prisma.track.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "track-paused",
                title: "Paused Track",
                albumId: "album-paused",
                filePath: "/music/paused.flac",
                album: {
                    artist: { name: "Paused Artist" },
                },
            },
        ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: true,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.enrichArtistsBatch(),
        ).resolves.toBe(0);
        await expect(
            enrichment.__unifiedEnrichmentTestables.enrichTrackTagsBatch(),
        ).resolves.toBe(0);
    });

    it("halts after vibe phase and exposes runtime-state getter/setter helpers", async () => {
        const { prisma, vibeAnalysisCleanupService } =
            setupUnifiedEnrichmentMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        (prisma.artist.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.track.count as jest.Mock).mockImplementation(
            async (args?: any) => {
                if (args?.where?.analysisStatus === "processing") return 0;
                if (args?.where?.analysisStatus === "completed") return 0;
                return 0;
            },
        );
        (
            vibeAnalysisCleanupService.cleanupStaleProcessing as jest.Mock
        ).mockImplementation(async () => {
            enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
                isPaused: true,
            });
            return { reset: 0 };
        });

        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: false,
            isRunning: false,
            isStopping: false,
            immediateEnrichmentRequested: false,
            consecutiveSystemFailures: 3,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });

        const runtimeState =
            enrichment.__unifiedEnrichmentTestables.__getRuntimeStateForTests();
        expect(runtimeState).toEqual(
            expect.objectContaining({
                isPaused: true,
                isRunning: false,
                isStopping: false,
                immediateEnrichmentRequested: false,
                lastRunTime: expect.any(Number),
            }),
        );
    });

    it("falls back to default claim ttl when ENRICHMENT_CLAIM_TTL_MS is invalid", async () => {
        const priorClaimTtl = process.env.ENRICHMENT_CLAIM_TTL_MS;
        process.env.ENRICHMENT_CLAIM_TTL_MS = "0";
        try {
            const { claimRedisPrimary } = setupUnifiedEnrichmentMocks();
            (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce(null);

            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const enrichment = require("../unifiedEnrichment");
            await enrichment.triggerEnrichmentNow();

            expect(claimRedisPrimary.set).toHaveBeenCalledWith(
                "enrichment:cycle:claim",
                expect.any(String),
                "EX",
                900,
                "NX",
            );
        } finally {
            if (priorClaimTtl === undefined) {
                delete process.env.ENRICHMENT_CLAIM_TTL_MS;
            } else {
                process.env.ENRICHMENT_CLAIM_TTL_MS = priorClaimTtl;
            }
        }
    });

    it("avoids re-subscribing control channel and ignores unknown control messages", async () => {
        jest.useFakeTimers();
        const { controlSubscriber, claimRedisPrimary, logger } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValue(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.startUnifiedEnrichmentWorker();
        await enrichment.startUnifiedEnrichmentWorker();

        expect(controlSubscriber.subscribe).toHaveBeenCalledTimes(1);
        const messageHandler = (
            controlSubscriber.on as jest.Mock
        ).mock.calls.find((call: any[]) => call[0] === "message")?.[1];
        expect(messageHandler).toBeTruthy();

        messageHandler("other:channel", "pause");
        messageHandler("enrichment:control", "unknown-command");

        expect(logger.debug).not.toHaveBeenCalledWith("Paused");
        expect(logger.debug).not.toHaveBeenCalledWith("Resumed");
        expect(logger.debug).not.toHaveBeenCalledWith(
            "Stopping gracefully - completing current item...",
        );

        await enrichment.stopUnifiedEnrichmentWorker();
    });
});

describe("enrichment failure details and retries", () => {
    it("records system cycle failures with string error payloads", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            enrichmentFailureService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        (enrichmentStateService.updateState as jest.Mock).mockImplementation(
            async (payload: any) => {
                if (payload?.status === "running") {
                    throw "state update string failure";
                }
                return undefined;
            },
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                entityId: "system",
                errorMessage: "state update string failure",
            }),
        );
    });

    it("records non-timeout artist failures as ENRICHMENT_ERROR for non-Error throws", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichSimilarArtist,
            enrichmentFailureService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "artist-string-fail",
                name: "Artist String Fail",
                mbid: "mbid-string-fail",
            },
        ]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue([]);
        (enrichSimilarArtist as jest.Mock).mockRejectedValueOnce(
            "artist plain failure",
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                entityType: "artist",
                entityId: "artist-string-fail",
                errorMessage: "artist plain failure",
                errorCode: "ENRICHMENT_ERROR",
            }),
        );
    });

    it("covers mood-tag include matching, _no_mood_tags fallback, and object-error track failure mapping", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            lastFmService,
            enrichmentFailureService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockImplementation(
            async (query?: any) => {
                if (query?.include?.album) {
                    return [
                        {
                            id: "track-mood-include",
                            title: "Mood Include",
                            albumId: "album-1",
                            filePath: "/music/mood-include.flac",
                            album: { artist: { name: "Artist One" } },
                        },
                        {
                            id: "track-mood-none",
                            title: "Mood None",
                            albumId: "album-2",
                            filePath: "/music/mood-none.flac",
                            album: { artist: { name: "Artist Two" } },
                        },
                        {
                            id: "track-mood-error",
                            title: "Mood Error",
                            albumId: "album-3",
                            filePath: "/music/mood-error.flac",
                            album: { artist: { name: "Artist Three" } },
                        },
                    ];
                }
                return [];
            },
        );
        (lastFmService.getTrackInfo as jest.Mock)
            .mockResolvedValueOnce({
                toptags: { tag: [{ name: "Ultra Chillwave Vibes" }] },
            })
            .mockResolvedValueOnce({
                toptags: { tag: [{ name: "Symphonic" }] },
            })
            .mockRejectedValueOnce({});

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(prisma.track.update).toHaveBeenCalledWith({
            where: { id: "track-mood-include" },
            data: {
                lastfmTags: expect.arrayContaining(["ultra chillwave vibes"]),
            },
        });
        expect(prisma.track.update).toHaveBeenCalledWith({
            where: { id: "track-mood-none" },
            data: { lastfmTags: ["_no_mood_tags"] },
        });
        expect(enrichmentFailureService.recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                entityType: "track",
                entityId: "track-mood-error",
                errorMessage: "[object Object]",
                errorCode: "LASTFM_ERROR",
            }),
        );
    });

    it("retries prisma helper for engine-exited and string retryable connection-reset errors", async () => {
        setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");

        const engineExitedOperation = jest
            .fn()
            .mockRejectedValueOnce(
                new Prisma.PrismaClientUnknownRequestError(
                    "Engine has already exited",
                ),
            )
            .mockResolvedValueOnce("engine-exited-recovered");
        const stringResetOperation = jest
            .fn()
            .mockRejectedValueOnce("Connection reset by peer")
            .mockResolvedValueOnce("string-reset-recovered");

        await expect(
            enrichment.__unifiedEnrichmentTestables.withPrismaRetry(
                "engine-exited-op",
                engineExitedOperation,
            ),
        ).resolves.toBe("engine-exited-recovered");
        await expect(
            enrichment.__unifiedEnrichmentTestables.withPrismaRetry(
                "string-reset-op",
                stringResetOperation,
            ),
        ).resolves.toBe("string-reset-recovered");
    });

    it("swallows reconnect failures during P2037 retry and succeeds on the next prisma attempt", async () => {
        jest.useFakeTimers();
        const { prisma } = setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");

        const tooManyConnectionsError =
            new Prisma.PrismaClientKnownRequestError("too many clients") as any;
        tooManyConnectionsError.code = "P2037";

        const operation = jest
            .fn()
            .mockRejectedValueOnce(tooManyConnectionsError)
            .mockResolvedValueOnce("recovered-after-reconnect");

        (prisma.$disconnect as jest.Mock).mockRejectedValueOnce(
            new Error("disconnect failed"),
        );
        (prisma.$connect as jest.Mock).mockRejectedValueOnce(
            new Error("connect failed"),
        );

        const retryPromise =
            enrichment.__unifiedEnrichmentTestables.withPrismaRetry(
                "p2037-retry-swallow",
                operation,
                enrichment.__unifiedEnrichmentTestables
                    .enrichmentPrismaRetryOptions,
            );

        await jest.advanceTimersByTimeAsync(1_000);
        await expect(retryPromise).resolves.toBe("recovered-after-reconnect");
        expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
        expect(prisma.$connect).toHaveBeenCalledTimes(1);
    });

    it("short-circuits podcast phase when no stale feeds exist", async () => {
        const { claimRedisPrimary, prisma, getFeatures, refreshPodcastFeed } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.podcast.count as jest.Mock).mockResolvedValueOnce(1);
        (prisma.podcast.findMany as jest.Mock).mockResolvedValueOnce([]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(refreshPodcastFeed).not.toHaveBeenCalled();
    });

    it("breaks podcast refresh loop when paused during iteration and handles zero new-episode refreshes", async () => {
        const { claimRedisPrimary, prisma, getFeatures, refreshPodcastFeed } =
            setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.podcast.count as jest.Mock).mockResolvedValueOnce(1);
        (prisma.podcast.findMany as jest.Mock).mockResolvedValueOnce([
            { id: "podcast-1", title: "Podcast One" },
            { id: "podcast-2", title: "Podcast Two" },
        ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        (refreshPodcastFeed as jest.Mock).mockImplementationOnce(async () => {
            enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
                isPaused: true,
            });
            return { newEpisodesCount: 0 };
        });

        await enrichment.runFullEnrichment();

        expect(refreshPodcastFeed).toHaveBeenCalledTimes(1);
    });

    it("returns immediately from runEnrichmentCycle when already paused without syncing state first", async () => {
        const { enrichmentStateService } = setupUnifiedEnrichmentMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            isPaused: true,
            isRunning: false,
            isStopping: false,
            immediateEnrichmentRequested: false,
            lastRunTime: 0,
        });

        await expect(
            enrichment.__unifiedEnrichmentTestables.runEnrichmentCycle(false),
        ).resolves.toEqual({
            artists: 0,
            tracks: 0,
            audioQueued: 0,
        });
        expect(enrichmentStateService.getState).not.toHaveBeenCalled();
    });

    it("handles core-complete cache checks when no mix keys exist", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            queueRedisPrimary,
            enrichmentStateService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            1,
            1,
            1,
            0,
            0,
            0,
            [{ count: BigInt(1) }],
            0,
            0,
        ]);
        (queueRedisPrimary.scan as jest.Mock).mockResolvedValue(["0", []]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: false })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: true });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        await enrichment.runFullEnrichment();

        expect(queueRedisPrimary.scan).toHaveBeenCalledWith(
            "0",
            "MATCH",
            "mixes:*",
            "COUNT",
            250,
        );
        expect(queueRedisPrimary.keys).not.toHaveBeenCalled();
        expect(queueRedisPrimary.del).not.toHaveBeenCalled();
    });

    it("includes artist, track, and audio failure components in completion error notifications", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            notificationService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.user.findMany as jest.Mock).mockResolvedValue([
            { id: "user-1" },
        ]);
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            1,
            1,
            1,
            0,
            0,
            0,
            [{ count: BigInt(1) }],
            0,
            0,
        ]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            sessionFailureCount: {
                artists: 1,
                tracks: 2,
                audio: 3,
            },
        });

        await enrichment.runFullEnrichment();

        expect(notificationService.create).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: "user-1",
                title: "Enrichment Completed with Errors",
                message: expect.stringContaining(
                    "artist(s), 2 track(s), 3 audio analysis",
                ),
            }),
        );
    });

    it("omits track failure component in completion error notifications when track failures are zero", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            notificationService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.user.findMany as jest.Mock).mockResolvedValue([
            { id: "user-1" },
        ]);
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            1,
            1,
            1,
            0,
            0,
            0,
            [{ count: BigInt(1) }],
            0,
            0,
        ]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            sessionFailureCount: {
                artists: 1,
                tracks: 0,
                audio: 2,
            },
        });

        await enrichment.runFullEnrichment();

        const createCallPayload = (notificationService.create as jest.Mock).mock
            .calls[0]?.[0];
        expect(createCallPayload).toEqual(
            expect.objectContaining({
                userId: "user-1",
                title: "Enrichment Completed with Errors",
            }),
        );
        expect(createCallPayload?.message).toContain("1 artist(s)");
        expect(createCallPayload?.message).toContain("2 audio analysis");
        expect(createCallPayload?.message).not.toContain("track(s)");
    });

    it("marks completion notifications sent even when no users are returned", async () => {
        const {
            claimRedisPrimary,
            prisma,
            getFeatures,
            enrichmentStateService,
            notificationService,
        } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockResolvedValueOnce("OK");
        getFeatures.mockResolvedValue({ vibeEmbeddings: false });
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.track.findMany as jest.Mock).mockResolvedValue(async () => []);
        (prisma.user.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.$transaction as jest.Mock).mockResolvedValue([
            [{ enrichmentStatus: "completed", _count: 1 }],
            1,
            1,
            1,
            0,
            0,
            0,
            [{ count: BigInt(1) }],
            0,
            0,
        ]);
        (enrichmentStateService.getState as jest.Mock)
            .mockResolvedValueOnce({ status: "idle" })
            .mockResolvedValueOnce({ coreCacheCleared: true })
            .mockResolvedValueOnce({
                pendingMoodBucketBackfill: false,
                moodBucketBackfillInProgress: false,
            })
            .mockResolvedValueOnce({ fullCacheCleared: true })
            .mockResolvedValueOnce({ completionNotificationSent: false });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        enrichment.__unifiedEnrichmentTestables.__setRuntimeStateForTests({
            sessionFailureCount: { artists: 1, tracks: 0, audio: 0 },
        });

        await enrichment.runFullEnrichment();

        expect(notificationService.create).not.toHaveBeenCalled();
        expect(notificationService.notifySystem).not.toHaveBeenCalled();
        expect(enrichmentStateService.updateState).toHaveBeenCalledWith(
            expect.objectContaining({ completionNotificationSent: true }),
        );
    });

    it("skips claim retry path when redis claim errors are undefined and not retryable", async () => {
        const { claimRedisPrimary, logger } = setupUnifiedEnrichmentMocks();
        (claimRedisPrimary.set as jest.Mock).mockRejectedValueOnce(undefined);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");
        const result = await enrichment.triggerEnrichmentNow();

        expect(result).toEqual({ artists: 0, tracks: 0, audioQueued: 0 });
        expect(claimRedisPrimary.disconnect).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining(
                "Failed to claim immediate enrichment cycle; skipping cycle",
            ),
            expect.objectContaining({
                message: "Scheduler Redis command failed (unknown)",
            }),
        );
    });

    it("covers unknown-request empty-message and undefined-error paths in prisma retry helper", async () => {
        setupUnifiedEnrichmentMocks();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Prisma } = require("../../utils/db");
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const enrichment = require("../unifiedEnrichment");

        const unknownEmptyOperation = jest
            .fn()
            .mockRejectedValueOnce(
                new Prisma.PrismaClientUnknownRequestError(""),
            );
        const undefinedErrorOperation = jest
            .fn()
            .mockRejectedValueOnce(undefined);

        await expect(
            enrichment.__unifiedEnrichmentTestables.withPrismaRetry(
                "unknown-empty-op",
                unknownEmptyOperation,
            ),
        ).rejects.toBeInstanceOf(Error);
        await expect(
            enrichment.__unifiedEnrichmentTestables.withPrismaRetry(
                "undefined-error-op",
                undefinedErrorOperation,
            ),
        ).rejects.toBeUndefined();
    });
});
