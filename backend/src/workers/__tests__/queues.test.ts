describe("workers/queues", () => {
    const originalEnv = process.env;

    afterEach(() => {
        process.env = originalEnv;
        jest.resetModules();
        jest.clearAllMocks();
    });

    function loadQueues(redisUrl: string) {
        process.env = { ...originalEnv };

        const bullCtor = jest
            .fn()
            .mockImplementation((name: string, options: unknown) => ({
                name,
                options,
                on: jest.fn(),
            }));

        const logger = {
            debug: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            child: jest.fn(),
        };
        logger.child.mockReturnValue(logger);

        jest.doMock("bull", () => ({
            __esModule: true,
            default: bullCtor,
        }));
        jest.doMock("../../config", () => ({
            config: {
                redisUrl,
            },
        }));
        jest.doMock("../../utils/logger", () => ({
            logger,
        }));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const queuesModule = require("../queues");

        return { queuesModule, bullCtor, logger };
    }

    it("parses rediss URL into Bull redis config including TLS", () => {
        const { bullCtor, queuesModule, logger } = loadQueues(
            "rediss://user:pass@cache.example:6381/2",
        );

        expect(bullCtor).toHaveBeenCalledTimes(14);
        const firstCallArgs = bullCtor.mock.calls[0];
        const firstQueueOptions = firstCallArgs[1];

        expect(firstCallArgs[0]).toBe("library-scan");
        expect(firstQueueOptions.redis).toEqual(
            expect.objectContaining({
                host: "cache.example",
                port: 6381,
                username: "user",
                password: "pass",
                db: 2,
                tls: {},
            }),
        );
        expect(queuesModule.queues).toHaveLength(14);
        expect(bullCtor.mock.calls.map((call) => call[0])).toEqual([
            "library-scan",
            "discover-weekly",
            "image-optimization",
            "file-validation",
            "audio-analysis",
            "worker-scheduler",
            "worker-scheduler-maintenance",
            "generic-import",
            "federation-sync",
            "album-download",
            "worker-artist-expansion",
            "scrobble-forwarding",
            "song-download",
            "release-lookup",
        ]);
        expect(logger.debug.mock.calls).toEqual([
            ["Bull queues initialized with stability settings"],
        ]);
    });

    it("falls back to localhost redis config when REDIS_URL is invalid", () => {
        const { bullCtor, logger } = loadQueues("://invalid");
        const firstQueueOptions = bullCtor.mock.calls[0][1];

        expect(firstQueueOptions.redis).toEqual({
            host: "127.0.0.1",
            port: 6379,
        });
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Failed to parse REDIS_URL"),
        );
    });

    it("bounds the library-scan queue's completed/failed Redis retention", () => {
        const { bullCtor } = loadQueues("redis://cache.example:6379/0");

        const scanCall = bullCtor.mock.calls.find(
            (call: any[]) => call[0] === "library-scan",
        );
        expect(scanCall).toBeDefined();
        // Most scanQueue.add() sites enqueue without per-job retention options,
        // so without this default Redis accumulates completed/failed scan
        // records unbounded (F24). The queue must cap them: last 100 completed
        // (enough for the recent-job status lookup) and 200 failed.
        expect(scanCall![1].defaultJobOptions).toEqual({
            removeOnComplete: 100,
            removeOnFail: 200,
        });
    });

    it("bounds generic import retries, stalled recovery, and Redis retention", () => {
        const { bullCtor } = loadQueues("redis://cache.example:6379/0");

        const importCall = bullCtor.mock.calls.find(
            (call: any[]) => call[0] === "generic-import",
        );

        expect(importCall).toBeDefined();
        expect(importCall![1].settings).toEqual(
            expect.objectContaining({
                stalledInterval: 30_000,
                lockDuration: 30_000,
                maxStalledCount: 1,
            }),
        );
        expect(importCall![1].defaultJobOptions).toEqual({
            attempts: 3,
            backoff: { type: "exponential", delay: 5_000 },
            removeOnComplete: 100,
            removeOnFail: 200,
        });
    });

    it("bounds album download retries, stalled recovery, and Redis retention", () => {
        const { bullCtor } = loadQueues("redis://cache.example:6379/0");
        const albumDownloadCall = bullCtor.mock.calls.find(
            (call: any[]) => call[0] === "album-download",
        );
        const artistExpansionCall = bullCtor.mock.calls.find(
            (call: any[]) => call[0] === "worker-artist-expansion",
        );

        expect(albumDownloadCall).toBeDefined();
        expect(artistExpansionCall).toBeDefined();
        expect(albumDownloadCall![1].settings).toEqual(
            expect.objectContaining({
                stalledInterval: 30_000,
                lockDuration: 30_000,
                maxStalledCount: 1,
            }),
        );
        expect(albumDownloadCall![1].defaultJobOptions).toEqual({
            attempts: 2,
            backoff: { type: "exponential", delay: 60_000 },
            removeOnComplete: 100,
            removeOnFail: 200,
        });
        expect(artistExpansionCall![1]).toEqual(albumDownloadCall![1]);
    });

    it("paces song downloads and bounds their retries and retention", () => {
        const { bullCtor } = loadQueues("redis://cache.example:6379/0");
        const [, options] = bullCtor.mock.calls.find(
            (call: any[]) => call[0] === "song-download",
        )!;

        expect(options.limiter).toEqual({ max: 1, duration: 3_000 });
        expect(options.defaultJobOptions).toEqual({
            attempts: 2,
            backoff: { type: "exponential", delay: 60_000 },
            removeOnComplete: 100,
            removeOnFail: 200,
        });
    });

    it("wires queue error and stalled handlers for observability", () => {
        const { bullCtor, logger } = loadQueues("redis://cache.example:6379/0");

        const firstQueueInstance = bullCtor.mock.results[0].value;
        const errorHandler = firstQueueInstance.on.mock.calls.find(
            (call: any[]) => call[0] === "error",
        )?.[1];
        const stalledHandler = firstQueueInstance.on.mock.calls.find(
            (call: any[]) => call[0] === "stalled",
        )?.[1];

        errorHandler(new Error("read ECONNRESET at private-fixture"));
        stalledHandler({ id: "job-1", data: { payload: true } });

        expect(logger.error).toHaveBeenCalledWith(
            "Bull queue error (library-scan)",
            { reason: "ECONNRESET" },
        );
        expect(logger.warn).toHaveBeenCalledWith(
            "Bull job stalled (library-scan)",
            { jobId: "job-1" },
        );
    });

    it("logs a stalled scrobble without the user id that Bull appends", () => {
        const { bullCtor, logger } = loadQueues("redis://cache.example:6379/0");
        const index = bullCtor.mock.calls.findIndex(
            ([name]: any[]) => name === "scrobble-forwarding",
        );
        const [, options] = bullCtor.mock.calls[index];
        const data = { userId: "user-1", kind: "scrobble" };
        const group = data[options.limiter.groupKey as keyof typeof data];
        const stalledHandler = bullCtor.mock.results[
            index
        ].value.on.mock.calls.find((call: any[]) => call[0] === "stalled")?.[1];

        stalledHandler({ id: `lastfm-scrobble-play-1:${group}`, data });

        expect(logger.warn).toHaveBeenCalledWith(
            "Bull job stalled (scrobble-forwarding)",
            { jobId: "lastfm-scrobble-play-1" },
        );
    });
});
