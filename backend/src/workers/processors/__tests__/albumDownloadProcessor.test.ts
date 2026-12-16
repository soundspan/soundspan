const mockResolveAlbumDownloadRouting = jest.fn();
const mockDownloadJobFindUnique = jest.fn();
const mockDownloadJobUpdate = jest.fn();
const mockDownloadJobUpdateMany = jest.fn();
const mockRunWithSchedulerClaim = jest.fn();
const mockExtendSchedulerClaim = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerDebug = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();
const mockProcessTidalDownload = jest.fn();
const mockProcessYoutubeDownload = jest.fn();
const mockProcessSoulseekDownload = jest.fn();
const mockStartDownload = jest.fn();

jest.mock("../../../services/downloadDispatcher", () => ({
    ...jest.requireActual("../../../services/downloadDispatcher"),
    resolveAlbumDownloadRouting: (...args: unknown[]) =>
        mockResolveAlbumDownloadRouting(...args),
}));

jest.mock("../../../services/downloadSourcePolicy", () => ({
    probeDownloadSourceAvailability: jest.fn(),
    resolveDownloadSource: jest.fn(),
}));

jest.mock("../../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../../../utils/db", () => ({
    prisma: {
        downloadJob: {
            findUnique: (...args: unknown[]) =>
                mockDownloadJobFindUnique(...args),
            update: (...args: unknown[]) => mockDownloadJobUpdate(...args),
            updateMany: (...args: unknown[]) =>
                mockDownloadJobUpdateMany(...args),
        },
    },
}));

jest.mock("../../../utils/schedulerClaim", () => ({
    extendSchedulerClaim: (...args: unknown[]) =>
        mockExtendSchedulerClaim(...args),
    runWithSchedulerClaim: (...args: unknown[]) =>
        mockRunWithSchedulerClaim(...args),
}));

jest.mock("../../../utils/logger", () => ({
    logger: {
        child: () => ({
            info: mockLoggerInfo,
            debug: mockLoggerDebug,
            warn: mockLoggerWarn,
            error: mockLoggerError,
        }),
    },
}));

jest.mock("../../../services/tidalLibraryDownload", () => ({
    processTidalDownload: (...args: unknown[]) =>
        mockProcessTidalDownload(...args),
}));

jest.mock("../../../services/youtubeLibraryDownload", () => ({
    processYoutubeDownload: (...args: unknown[]) =>
        mockProcessYoutubeDownload(...args),
}));

jest.mock("../../../services/soulseekLibraryDownload", () => ({
    processSoulseekDownload: (...args: unknown[]) =>
        mockProcessSoulseekDownload(...args),
}));

jest.mock("../../../services/simpleDownloadManager", () => ({
    simpleDownloadManager: {
        startDownload: (...args: unknown[]) => mockStartDownload(...args),
    },
}));

import type { Job } from "bull";
import {
    AlbumDownloadFailedError,
    __albumDownloadProcessorTestables,
    finalizeAlbumDownloadQueueFailure,
    processAlbumDownload,
    requeueAlbumDownloadAfterContention,
} from "../albumDownloadProcessor";

const payload = {
    jobId: "download-job-1",
    type: "album",
    mbid: "release-group-1",
    subject: "Artist - Album",
    artistName: "Artist",
    albumTitle: "Album",
    artistMbid: "artist-mbid-1",
} as const;
const availability = {
    tidal: true,
    lidarr: true,
    soulseek: true,
    youtube: true,
} as const;
const routingJob = {
    id: payload.jobId,
    userId: "user-1",
    metadata: { preserved: true },
};

function dispatchRouting(source: "tidal" | "youtube" | "lidarr" | "soulseek") {
    return {
        kind: "dispatch" as const,
        source,
        availability,
        job: routingJob,
        names: { artist: "Artist", album: "Album" },
        userId: "user-1",
    };
}

describe("album download queue processor", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRunWithSchedulerClaim.mockReset();
        mockResolveAlbumDownloadRouting.mockResolvedValue(
            dispatchRouting("tidal"),
        );
        mockDownloadJobFindUnique.mockResolvedValue({ status: "processing" });
        mockDownloadJobUpdate.mockResolvedValue({});
        mockDownloadJobUpdateMany.mockReset().mockResolvedValue({ count: 1 });
        mockExtendSchedulerClaim.mockResolvedValue(true);
        mockProcessTidalDownload.mockResolvedValue(undefined);
        mockProcessYoutubeDownload.mockResolvedValue(undefined);
        mockProcessSoulseekDownload.mockResolvedValue(undefined);
        mockStartDownload.mockResolvedValue({ success: true });
        mockRunWithSchedulerClaim.mockImplementation(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: (claimToken: string) => Promise<void>,
            ) => ({ acquired: true, value: await operation("claim-token") }),
        );
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it.each(["cancelled", "exhausted", null])(
        "skips a %s row before routing a redelivery",
        async (status) => {
            mockDownloadJobFindUnique.mockResolvedValueOnce(
                status && { status },
            );
            const progress = jest.fn().mockResolvedValue(undefined);
            await processAlbumDownload({ data: payload, progress } as any);

            expect(mockResolveAlbumDownloadRouting).not.toHaveBeenCalled();
            expect(mockProcessTidalDownload).not.toHaveBeenCalled();
            expect(progress).toHaveBeenLastCalledWith(100);
        },
    );

    it.each(["lidarr", "soulseek", "tidal", "youtube"] as const)(
        "skips %s dispatch when cancellation wins after routing",
        async (source) => {
            mockResolveAlbumDownloadRouting.mockResolvedValueOnce(
                dispatchRouting(source),
            );
            mockDownloadJobUpdateMany.mockResolvedValueOnce({ count: 0 });
            const progress = jest.fn().mockResolvedValue(undefined);
            await processAlbumDownload({ data: payload, progress } as any);

            expect(mockStartDownload).not.toHaveBeenCalled();
            expect(mockProcessTidalDownload).not.toHaveBeenCalled();
            expect(mockProcessYoutubeDownload).not.toHaveBeenCalled();
            expect(mockProcessSoulseekDownload).not.toHaveBeenCalled();
            expect(progress).toHaveBeenLastCalledWith(100);
        },
    );

    it.each([
        { currentSource: "youtube", youtubeAlbumBrowseId: "MPRE123" },
        { currentSource: "tidal", tidalAlbumId: 123 },
    ])(
        "defers a second delivery while the $currentSource request is in flight",
        async (identity) => {
            const routing = dispatchRouting(
                identity.currentSource === "tidal" ? "tidal" : "youtube",
            );
            mockResolveAlbumDownloadRouting.mockResolvedValueOnce({
                ...routing,
                job: {
                    ...routingJob,
                    status: "processing",
                    metadata: {
                        ...identity,
                        albumSubmittedAt: new Date().toISOString(),
                    },
                },
            });
            const outcome = await processAlbumDownload({
                data: payload,
                progress: jest.fn(),
            } as unknown as Job<unknown>);
            expect(outcome).toMatchObject({
                kind: "contention-wait",
                payload: { claimWaitAttempts: 1 },
            });
            expect(mockProcessYoutubeDownload).not.toHaveBeenCalled();
            expect(mockProcessTidalDownload).not.toHaveBeenCalled();
            expect(mockDownloadJobUpdateMany).not.toHaveBeenCalled();
        },
    );

    it("rejects a stale route when another processor submits an album during resolution", async () => {
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce(
            dispatchRouting("lidarr"),
        );
        mockDownloadJobUpdateMany.mockImplementationOnce(({ where }) => ({
            count: where.metadata?.equals?.preserved ? 0 : 1,
        }));
        mockDownloadJobFindUnique.mockResolvedValue({
            id: payload.jobId,
            status: "processing",
            metadata: {
                currentSource: "youtube",
                youtubeAlbumJobId: "729aa82df65d45e9b163bcbae7b81a31",
            },
        });
        const outcome = await processAlbumDownload({
            data: payload,
            progress: jest.fn(),
        } as unknown as Job<unknown>);
        expect(outcome).toMatchObject({ kind: "contention-wait" });
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("does not overwrite cancellation when provider resolution fails", async () => {
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce({
            kind: "fail",
            job: routingJob,
            resolution: {
                source: "lidarr",
                error: "No source",
                statusText: "Failed",
            },
        });
        mockDownloadJobUpdateMany.mockResolvedValueOnce({ count: 0 });
        await processAlbumDownload({
            data: payload,
            progress: jest.fn(),
        } as any);
        expect(mockDownloadJobUpdate).not.toHaveBeenCalled();
        expect(mockDownloadJobUpdateMany).toHaveBeenCalledTimes(1);
    });

    it("acquires the claim before dispatching a TIDAL-routed album", async () => {
        const ordering: string[] = [];
        mockProcessTidalDownload.mockImplementationOnce(async () => {
            ordering.push("dispatch");
        });
        mockRunWithSchedulerClaim.mockImplementationOnce(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: (claimToken: string) => Promise<void>,
            ) => {
                ordering.push("acquired");
                return {
                    acquired: true,
                    value: await operation("claim-token"),
                };
            },
        );
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await processAlbumDownload(job);

        expect(mockResolveAlbumDownloadRouting).toHaveBeenCalledWith(payload);
        expect(mockRunWithSchedulerClaim).toHaveBeenCalledWith(
            "scheduler-claim:album-download",
            15 * 60_000,
            "album download",
            expect.any(Function),
        );
        expect(mockProcessTidalDownload).toHaveBeenCalledWith(
            payload.jobId,
            "Artist",
            "Album",
            "user-1",
        );
        expect(ordering).toEqual(["acquired", "dispatch"]);
        expect(job.progress).toHaveBeenNthCalledWith(1, 0);
        expect(job.progress).toHaveBeenNthCalledWith(2, 100);
    });

    it("acquires the claim before dispatching a YouTube-routed album", async () => {
        const ordering: string[] = [];
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce(
            dispatchRouting("youtube"),
        );
        mockProcessYoutubeDownload.mockImplementationOnce(async () => {
            ordering.push("dispatch");
        });
        mockRunWithSchedulerClaim.mockImplementationOnce(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: (claimToken: string) => Promise<void>,
            ) => {
                ordering.push("acquired");
                return {
                    acquired: true,
                    value: await operation("claim-token"),
                };
            },
        );
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await processAlbumDownload(job);

        expect(mockRunWithSchedulerClaim).toHaveBeenCalledTimes(1);
        expect(mockProcessYoutubeDownload).toHaveBeenCalledWith(
            payload.jobId,
            "Artist",
            "Album",
            "user-1",
        );
        expect(ordering).toEqual(["acquired", "dispatch"]);
    });

    it("dispatches a Lidarr-routed album through the manager without a claim", async () => {
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce(
            dispatchRouting("lidarr"),
        );
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await processAlbumDownload(job);

        expect(mockRunWithSchedulerClaim).not.toHaveBeenCalled();
        expect(mockExtendSchedulerClaim).not.toHaveBeenCalled();
        expect(mockStartDownload).toHaveBeenCalledWith(
            payload.jobId,
            "Artist",
            "Album",
            payload.mbid,
            "user-1",
            false,
            payload.artistMbid,
        );
    });

    it("acquires the renewable claim before dispatching a Soulseek-routed album", async () => {
        const ordering: string[] = [];
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce(
            dispatchRouting("soulseek"),
        );
        mockProcessSoulseekDownload.mockImplementationOnce(async () => {
            ordering.push("dispatch");
        });
        mockRunWithSchedulerClaim.mockImplementationOnce(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: (claimToken: string) => Promise<void>,
            ) => {
                ordering.push("acquired");
                return {
                    acquired: true,
                    value: await operation("claim-token"),
                };
            },
        );
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await processAlbumDownload(job);

        expect(mockRunWithSchedulerClaim).toHaveBeenCalledWith(
            "scheduler-claim:album-download",
            15 * 60_000,
            "album download",
            expect.any(Function),
        );
        expect(mockProcessSoulseekDownload).toHaveBeenCalledWith(
            payload.jobId,
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockStartDownload).not.toHaveBeenCalled();
        expect(ordering).toEqual(["acquired", "dispatch"]);
    });

    it("surfaces a persisted Soulseek failure without redispatching", async () => {
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce(
            dispatchRouting("soulseek"),
        );
        mockDownloadJobFindUnique
            .mockResolvedValueOnce({ status: "pending" })
            .mockResolvedValueOnce({ status: "processing" })
            .mockResolvedValueOnce({ status: "failed" });
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(processAlbumDownload(job)).rejects.toBeInstanceOf(
            AlbumDownloadFailedError,
        );

        expect(mockProcessSoulseekDownload).toHaveBeenCalledTimes(1);
        expect(mockStartDownload).not.toHaveBeenCalled();
        expect(job.progress).toHaveBeenCalledTimes(1);
    });

    it("persists a failed resolution without a claim", async () => {
        mockResolveAlbumDownloadRouting.mockResolvedValueOnce({
            kind: "fail",
            job: routingJob,
            resolution: {
                kind: "fail",
                source: "tidal",
                error: "Download source unavailable",
                statusText: "tidal unavailable — skipped",
            },
        });
        mockDownloadJobFindUnique
            .mockResolvedValueOnce({ status: "pending" })
            .mockResolvedValueOnce({ status: "failed" });
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(processAlbumDownload(job)).rejects.toBeInstanceOf(
            AlbumDownloadFailedError,
        );

        expect(mockRunWithSchedulerClaim).not.toHaveBeenCalled();
        expect(mockExtendSchedulerClaim).not.toHaveBeenCalled();
        expect(mockDownloadJobUpdateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: payload.jobId,
                metadata: { equals: routingJob.metadata },
                status: { in: ["pending", "processing"] },
            }),
            data: {
                status: "failed",
                error: "Download source unavailable",
                completedAt: expect.any(Date),
                metadata: {
                    preserved: true,
                    currentSource: "tidal",
                    statusText: "tidal unavailable — skipped",
                    failedAt: expect.any(String),
                },
            },
        });
    });

    it("drains a slow renewal before releasing and starts none post-release", async () => {
        jest.useFakeTimers();
        let finishDispatch!: () => void;
        let finishRenewal!: () => void;
        const ordering: string[] = [];
        mockProcessTidalDownload.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishDispatch = resolve;
                }),
        );
        mockExtendSchedulerClaim.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    ordering.push("renewal-started");
                    finishRenewal = () => {
                        ordering.push("renewal-finished");
                        resolve(true);
                    };
                }),
        );
        mockRunWithSchedulerClaim.mockImplementationOnce(
            async (
                _claimKey: string,
                _ttlMs: number,
                _operationName: string,
                operation: (claimToken: string) => Promise<void>,
            ) => {
                await operation("claim-token");
                ordering.push("release");
                return { acquired: true, value: undefined };
            },
        );
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        const processing = processAlbumDownload(job);
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(5 * 60_000);

        expect(mockExtendSchedulerClaim).toHaveBeenCalledWith(
            "scheduler-claim:album-download",
            "claim-token",
            15 * 60_000,
        );

        finishDispatch();
        await jest.advanceTimersByTimeAsync(0);
        expect(ordering).toEqual(["renewal-started"]);
        expect(job.progress).toHaveBeenCalledTimes(1);

        finishRenewal();
        await processing;
        expect(ordering).toEqual([
            "renewal-started",
            "renewal-finished",
            "release",
        ]);

        await jest.advanceTimersByTimeAsync(5 * 60_000);
        expect(mockExtendSchedulerClaim).toHaveBeenCalledTimes(1);
    });

    it("rejects poison payloads before invoking dispatch", async () => {
        const job = {
            data: { ...payload, type: "artist", unexpected: true },
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(processAlbumDownload(job)).rejects.toThrow();

        expect(mockResolveAlbumDownloadRouting).not.toHaveBeenCalled();
        expect(job.progress).not.toHaveBeenCalled();
    });

    it("rejects poison payloads before dispatch", async () => {
        const job = {
            data: { ...payload, unexpected: true },
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(processAlbumDownload(job)).rejects.toThrow();

        expect(mockResolveAlbumDownloadRouting).not.toHaveBeenCalled();
        expect(job.progress).not.toHaveBeenCalled();
    });

    it("propagates dispatcher rejection without reporting completion", async () => {
        const error = new Error("sidecar unavailable");
        mockProcessTidalDownload.mockRejectedValueOnce(error);
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(processAlbumDownload(job)).rejects.toBe(error);

        expect(job.progress).toHaveBeenCalledTimes(1);
        expect(job.progress).toHaveBeenCalledWith(0);
    });

    it("skips dispatch when a stalled redelivery finds a completed row", async () => {
        mockDownloadJobFindUnique.mockResolvedValueOnce({
            status: "completed",
        });
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await processAlbumDownload(job);

        expect(mockResolveAlbumDownloadRouting).not.toHaveBeenCalled();
        expect(mockRunWithSchedulerClaim).not.toHaveBeenCalled();
        expect(mockDownloadJobFindUnique).toHaveBeenCalledTimes(1);
        expect(mockLoggerInfo).toHaveBeenCalledWith(
            "Skipping completed album download redelivery",
            { jobId: payload.jobId },
        );
    });

    it("throws a typed failure when dispatch persists failed status", async () => {
        mockDownloadJobFindUnique
            .mockResolvedValueOnce({ status: "pending" })
            .mockResolvedValueOnce({ status: "processing" })
            .mockResolvedValueOnce({ status: "failed" });
        const job = {
            data: payload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(processAlbumDownload(job)).rejects.toBeInstanceOf(
            AlbumDownloadFailedError,
        );

        expect(mockProcessTidalDownload).toHaveBeenCalledTimes(1);
        expect(job.progress).toHaveBeenCalledTimes(1);
    });

    it("re-enqueues a contended job with its stable id and completes after the claim frees", async () => {
        mockRunWithSchedulerClaim
            .mockResolvedValueOnce({ acquired: false })
            .mockImplementationOnce(
                async (
                    _claimKey: string,
                    _ttlMs: number,
                    _operationName: string,
                    operation: (claimToken: string) => Promise<void>,
                ) => ({
                    acquired: true,
                    value: await operation("claim-token"),
                }),
            );
        const queue = {
            add: jest.fn().mockResolvedValue({ id: "albumdl:download-job-1" }),
        };
        const remove = jest.fn().mockResolvedValue(undefined);
        const firstJob = {
            id: "albumdl:download-job-1",
            name: "album-download",
            data: payload,
            opts: { priority: 7, attempts: 2, removeOnComplete: 100 },
            queue,
            progress: jest.fn().mockResolvedValue(undefined),
            remove,
        } as any;

        const waitOutcome =
            await __albumDownloadProcessorTestables.processAlbumDownloadWithPolicy(
                firstJob,
                { delayMs: 25, maxWaitAttempts: 2 },
            );

        expect(mockProcessTidalDownload).not.toHaveBeenCalled();
        expect(queue.add).not.toHaveBeenCalled();
        await requeueAlbumDownloadAfterContention(firstJob, waitOutcome);

        expect(remove).toHaveBeenCalledTimes(1);
        expect(queue.add).toHaveBeenCalledWith(
            "album-download",
            { ...payload, claimWaitAttempts: 1 },
            expect.objectContaining({
                jobId: "albumdl:download-job-1",
                delay: 25,
                priority: 7,
                attempts: 2,
            }),
        );
        expect(remove.mock.invocationCallOrder[0]).toBeLessThan(
            queue.add.mock.invocationCallOrder[0],
        );
        expect(firstJob.progress).toHaveBeenCalledTimes(1);

        const delayedPayload = queue.add.mock.calls[0][1];
        const delayedJob = {
            ...firstJob,
            data: delayedPayload,
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;
        await __albumDownloadProcessorTestables.processAlbumDownloadWithPolicy(
            delayedJob,
            { delayMs: 25, maxWaitAttempts: 2 },
        );

        expect(mockRunWithSchedulerClaim).toHaveBeenCalledTimes(2);
        expect(mockProcessTidalDownload).toHaveBeenCalledTimes(1);
        expect(delayedJob.progress).toHaveBeenLastCalledWith(100);
    });

    it("surfaces the existing timeout text after claim re-enqueue exhaustion", async () => {
        mockRunWithSchedulerClaim.mockResolvedValue({ acquired: false });
        const job = {
            id: "bull-job-3",
            name: "album-download",
            data: { ...payload, claimWaitAttempts: 2 },
            opts: {},
            queue: { add: jest.fn() },
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(
            __albumDownloadProcessorTestables.processAlbumDownloadWithPolicy(
                job,
                { delayMs: 25, maxWaitAttempts: 2 },
            ),
        ).rejects.toThrow("Timed out waiting for the album download claim");

        expect(mockRunWithSchedulerClaim).toHaveBeenCalledTimes(1);
        expect(job.queue.add).not.toHaveBeenCalled();
        expect(mockProcessTidalDownload).not.toHaveBeenCalled();
    });

    it("does not dispatch a residual lineage after another lineage marks the row failed", async () => {
        mockRunWithSchedulerClaim.mockResolvedValue({ acquired: false });
        const exhaustedJob = {
            id: "legacy-lineage-1",
            name: "album-download",
            data: { ...payload, claimWaitAttempts: 2 },
            opts: {},
            queue: { add: jest.fn() },
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;

        await expect(
            __albumDownloadProcessorTestables.processAlbumDownloadWithPolicy(
                exhaustedJob,
                { delayMs: 25, maxWaitAttempts: 2 },
            ),
        ).rejects.toThrow("Timed out waiting for the album download claim");
        await finalizeAlbumDownloadQueueFailure(
            exhaustedJob,
            new Error("claim wait exhausted"),
            "failed",
        );

        mockDownloadJobFindUnique.mockResolvedValueOnce({ status: "failed" });
        const residualJob = {
            id: "legacy-lineage-2",
            name: "album-download",
            data: { ...payload, claimWaitAttempts: 1 },
            opts: {},
            queue: { add: jest.fn() },
            progress: jest.fn().mockResolvedValue(undefined),
        } as any;
        await __albumDownloadProcessorTestables.processAlbumDownloadWithPolicy(
            residualJob,
            { delayMs: 25, maxWaitAttempts: 2 },
        );

        expect(mockDownloadJobUpdateMany).toHaveBeenCalledTimes(1);
        expect(mockResolveAlbumDownloadRouting).toHaveBeenCalledTimes(1);
        expect(mockRunWithSchedulerClaim).toHaveBeenCalledTimes(1);
        expect(mockProcessTidalDownload).not.toHaveBeenCalled();
        expect(residualJob.queue.add).not.toHaveBeenCalled();
    });

    it("finalizes an additive poison payload when it still carries a valid job id", async () => {
        mockDownloadJobFindUnique.mockResolvedValueOnce({
            ...routingJob,
            status: "processing",
        });
        const job = {
            data: {
                jobId: payload.jobId,
                type: "future-album-version",
                additiveField: true,
            },
        } as any;

        await finalizeAlbumDownloadQueueFailure(
            job,
            new Error("poison payload"),
            "failed",
        );

        expect(mockDownloadJobUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ id: payload.jobId }),
            }),
        );
    });

    const submitted = {
        queuedVia: "album-download-queue",
        currentSource: "youtube",
    };
    const savedId = "a".repeat(32);
    it.each([
        ["artist", routingJob.metadata],
        ["album", { ...submitted, youtubeAlbumJobId: savedId }, "pending"],
        ["album", { currentSource: "youtube", youtubeAlbumJobId: savedId }],
        ["album", { ...submitted, youtubeAlbumJobId: "invalid" }],
        [
            "album",
            {
                ...submitted,
                youtubeAlbumBrowseId: "MPRE123",
                albumSubmittedAt: new Date(0).toISOString(),
            },
        ],
    ] as const)(
        "fails only the observed %s attempt when recovery cannot resume %j",
        async (type, metadata, status: string = "processing") => {
            const current = {
                ...routingJob,
                type,
                metadata,
                targetMbid: payload.mbid,
            };
            mockDownloadJobFindUnique.mockResolvedValueOnce({
                ...current,
                status,
            });
            const job = {
                data: { jobId: current.id },
                getState: jest.fn().mockResolvedValue("failed"),
            } as unknown as Job<unknown>;
            await finalizeAlbumDownloadQueueFailure(
                job,
                new Error("raw failure"),
            );
            expect(job.getState).toHaveBeenCalledTimes(1);
            expect(mockDownloadJobUpdateMany).toHaveBeenCalledWith({
                where: {
                    ...current,
                    metadata: { equals: current.metadata },
                    status: { in: ["pending", "processing"] },
                },
                data: {
                    status: "failed",
                    error: "Download failed",
                    completedAt: expect.any(Date),
                },
            });
        },
    );

    it("leaves a terminal persisted job unchanged", async () => {
        mockDownloadJobFindUnique.mockResolvedValueOnce(null);
        const job = {
            data: payload,
            getState: jest.fn().mockResolvedValue("failed"),
        } as any;

        await expect(
            finalizeAlbumDownloadQueueFailure(job, new Error("raw failure")),
        ).resolves.toBeUndefined();

        expect(mockDownloadJobUpdateMany).not.toHaveBeenCalled();
    });

    it("re-checks Bull state and skips jobs that are still retrying", async () => {
        const job = {
            data: payload,
            getState: jest.fn().mockResolvedValue("delayed"),
        } as any;

        await finalizeAlbumDownloadQueueFailure(job, new Error("retrying"));

        expect(job.getState).toHaveBeenCalledTimes(1);
        expect(mockDownloadJobUpdateMany).not.toHaveBeenCalled();
    });

    it("logs and survives persistence rejection", async () => {
        const persistenceError = new Error("database unavailable");
        mockDownloadJobUpdateMany.mockRejectedValueOnce(persistenceError);
        const job = {
            id: "bull-job-1",
            data: payload,
            getState: jest.fn().mockResolvedValue("failed"),
        } as any;

        await expect(
            finalizeAlbumDownloadQueueFailure(job, new Error("raw failure")),
        ).resolves.toBeUndefined();

        expect(mockLoggerError).toHaveBeenCalledWith(
            "Failed to persist exhausted album download queue failure",
            { jobId: payload.jobId, error: persistenceError },
        );
    });
});
