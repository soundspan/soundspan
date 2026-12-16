jest.mock("../../utils/logger", () => ({
    logger: (() => {
        const scopedLogger = {
            child: jest.fn(),
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        };
        scopedLogger.child.mockReturnValue(scopedLogger);
        return scopedLogger;
    })(),
}));

jest.mock("../../utils/db", () => ({
    prisma: {
        importJob: {
            findMany: jest.fn(),
        },
    },
}));

jest.mock("../../workers/queues", () => ({
    genericImportQueue: {
        add: jest.fn(),
        getJob: jest.fn(),
        isReady: jest.fn(),
    },
}));

jest.mock("../importJobStore", () => ({
    ...jest.requireActual("../importJobStore"),
    importJobStore: {
        startResolution: jest.fn(),
        stagePlaylist: jest.fn(),
        failJob: jest.fn(),
    },
}));

jest.mock("../playlistImportService", () => ({
    playlistImportService: {
        previewImport: jest.fn(),
        importPlaylist: jest.fn(),
    },
}));

import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { genericImportQueue } from "../../workers/queues";
import { importJobStore } from "../importJobStore";
import { playlistImportService } from "../playlistImportService";
import { genericImportJobRunner } from "../genericImportJobRunner";

describe("generic import job runner", () => {
    const startResolution = jest.mocked(importJobStore.startResolution);
    const failJob = jest.mocked(importJobStore.failJob);
    const mockPreviewImport = playlistImportService.previewImport as jest.Mock;
    const mockImportPlaylist =
        playlistImportService.importPlaylist as jest.Mock;
    const mockQueueAdd = genericImportQueue.add as jest.Mock;
    const mockQueueGetJob = genericImportQueue.getJob as jest.Mock;
    const mockQueueReady = genericImportQueue.isReady as jest.Mock;
    const mockFindMany = prisma.importJob.findMany as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        mockQueueAdd.mockResolvedValue({ id: "queued-job" });
        mockQueueGetJob.mockResolvedValue(null);
        mockQueueReady.mockResolvedValue(undefined);
        mockFindMany.mockResolvedValue([]);
        startResolution.mockResolvedValue({
            id: "fixture",
            updatedAt: new Date(1),
            userId: "listener",
            sourceUrl: "https://example.invalid/",
            requestedPlaylistName: null,
        });
        failJob.mockResolvedValue(true);
    });

    it("durably enqueues a persisted job with a stable queue identity", async () => {
        genericImportJobRunner.enqueue("job-durable");
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(mockQueueAdd).toHaveBeenCalledWith(
            "generic-import-run",
            { jobId: "job-durable" },
            { jobId: "job-durable" },
        );
    });

    it("coalesces duplicate submissions onto the existing durable queue job", async () => {
        mockQueueGetJob.mockResolvedValueOnce({
            getState: jest.fn().mockResolvedValue("waiting"),
        });

        genericImportJobRunner.enqueue("job-already-queued");
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(mockQueueAdd).not.toHaveBeenCalled();
        expect(failJob).not.toHaveBeenCalled();
    });

    it("logs queue persistence failures without leaking an unhandled rejection", async () => {
        const queueError = new Error("redis credentials rejected");
        mockQueueAdd.mockRejectedValueOnce(queueError);

        genericImportJobRunner.enqueue("job-queue-failure");
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(logger.error).toHaveBeenCalledWith(
            "Failed to enqueue persisted import job",
            expect.objectContaining({
                jobId: "job-queue-failure",
                error: { name: "unknown" },
            }),
        );
    });

    it("requeues a bounded batch of active persisted jobs for recovery", async () => {
        mockFindMany.mockResolvedValueOnce([
            { id: "pending-job" },
            { id: "resolving-job" },
            { id: "creating-job" },
            { id: "cancelling-job" },
        ]);

        await expect(genericImportJobRunner.recoverActiveJobs()).resolves.toBe(
            4,
        );

        expect(mockFindMany).toHaveBeenCalledWith({
            where: {
                createdPlaylistId: null,
                status: {
                    in: [
                        "pending",
                        "resolving",
                        "creating_playlist",
                        "cancelling",
                    ],
                },
            },
            orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
            select: { id: true },
            take: 100,
        });
        expect(mockQueueAdd).toHaveBeenCalledTimes(4);
        expect(mockQueueAdd).toHaveBeenNthCalledWith(
            4,
            "generic-import-run",
            { jobId: "cancelling-job" },
            { jobId: "cancelling-job" },
        );
    });

    it("terminalizes stale persisted state when its queue retries were already exhausted", async () => {
        mockFindMany.mockResolvedValueOnce([{ id: "exhausted-job" }]);
        mockQueueGetJob.mockResolvedValueOnce({
            getState: jest.fn().mockResolvedValue("failed"),
        });

        await expect(genericImportJobRunner.recoverActiveJobs()).resolves.toBe(
            1,
        );

        expect(mockQueueAdd).not.toHaveBeenCalled();
        expect(failJob).toHaveBeenCalledWith(
            "exhausted-job",
            "Generic import job failed",
        );
    });

    it("never requeues more than the recovery batch capacity in one sweep", async () => {
        mockFindMany.mockResolvedValueOnce(
            Array.from({ length: 101 }, (_, index) => ({
                id: `bounded-job-${index}`,
            })),
        );

        await expect(genericImportJobRunner.recoverActiveJobs()).resolves.toBe(
            100,
        );

        expect(mockQueueAdd).toHaveBeenCalledTimes(100);
        expect(mockQueueAdd).not.toHaveBeenCalledWith(
            "generic-import-run",
            { jobId: "bounded-job-100" },
            expect.anything(),
        );
    });

    it("registers bounded startup and periodic recovery jobs", async () => {
        await genericImportJobRunner.registerRecoveryJobs();

        expect(mockQueueReady).toHaveBeenCalledTimes(1);
        expect(mockQueueAdd).toHaveBeenNthCalledWith(
            1,
            "generic-import-recover",
            { trigger: "startup" },
            expect.objectContaining({
                jobId: "generic-import-recovery:startup",
                removeOnComplete: true,
                removeOnFail: true,
            }),
        );
        expect(mockQueueAdd).toHaveBeenNthCalledWith(
            2,
            "generic-import-recover",
            { trigger: "repeat" },
            expect.objectContaining({
                jobId: "generic-import-recovery:repeat",
                repeat: { every: 60_000 },
                removeOnComplete: true,
                removeOnFail: 10,
            }),
        );
    });

    it("passes the selected preview, custom name and worker revision to playlist creation", async () => {
        const job = {
            id: "import",
            updatedAt: new Date(1),
            userId: "listener",
            sourceUrl: "https://example.invalid/",
            requestedPlaylistName: "Roadtrip",
        };
        const revision = { id: job.id, updatedAt: new Date(2) };
        const preview = {
            playlistName: "Provider title",
            resolved: [],
            summary: {
                total: 0,
                local: 0,
                youtube: 0,
                tidal: 0,
                unresolved: 0,
            },
        };
        startResolution.mockResolvedValueOnce(job);
        mockPreviewImport.mockResolvedValueOnce(preview);
        jest.mocked(importJobStore.stagePlaylist).mockResolvedValueOnce(
            revision,
        );
        await genericImportJobRunner.runJob(job.id);
        expect(mockPreviewImport).toHaveBeenCalledWith(
            job.userId,
            job.sourceUrl,
        );
        expect(importJobStore.stagePlaylist).toHaveBeenCalledWith(job, preview);
        expect(mockImportPlaylist).toHaveBeenCalledWith(
            job.userId,
            preview,
            "Roadtrip",
            revision,
        );
    });

    it("rethrows retryable failures without prematurely making the job terminal", async () => {
        const retryableError = Object.assign(new Error("private-fixture"), {
            response: { status: 503, data: "private-fixture" },
        });
        mockPreviewImport.mockRejectedValueOnce(retryableError);

        await expect(
            genericImportJobRunner.runJob("job-retry", {
                retryFailures: true,
                finalAttempt: false,
            }),
        ).rejects.toBe(retryableError);

        expect(failJob).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            "Import job attempt failed; queue retry remains",
            expect.objectContaining({
                jobId: "job-retry",
                error: { status: 503 },
            }),
        );
    });

    it.each([
        ["last queue attempt", true],
        ["direct caller", false],
    ] as const)(
        "saves a safe failure for the %s",
        async (_label, retryFailures) => {
            const error = new Error("private-fixture");
            mockPreviewImport.mockRejectedValueOnce(error);
            const run = genericImportJobRunner.runJob("failed", {
                retryFailures,
                finalAttempt: true,
            });
            if (retryFailures) await expect(run).rejects.toBe(error);
            else await run;
            expect(mockImportPlaylist).not.toHaveBeenCalled();
            expect(failJob).toHaveBeenCalledWith(
                "failed",
                "Generic import job failed",
                new Date(1),
            );
            expect(logger.error).toHaveBeenCalledWith("Import job failed", {
                jobId: "failed",
                error: { name: "unknown" },
            });
        },
    );

    it("keeps claim failures retryable and logs only a safe summary", async () => {
        const error = new Error("private-fixture");
        startResolution.mockRejectedValueOnce(error);
        await expect(
            genericImportJobRunner.runJob("claim", { retryFailures: true }),
        ).rejects.toBe(error);
        expect(logger.error).toHaveBeenCalledWith("Failed to start import", {
            jobId: "claim",
            error: { name: "unknown" },
        });
        expect(failJob).not.toHaveBeenCalled();
    });

    it("stops before resolution when the job is terminal or cancelling", async () => {
        startResolution.mockResolvedValueOnce(null);
        await genericImportJobRunner.runJob("cancelled");
        expect(mockPreviewImport).not.toHaveBeenCalled();
        expect(failJob).not.toHaveBeenCalled();
    });

    it("reports a late failure safely without failing a newer attempt", async () => {
        mockPreviewImport.mockRejectedValueOnce(new Error("private-fixture"));
        failJob.mockResolvedValueOnce(false);
        await genericImportJobRunner.runJob("stale", {
            retryFailures: true,
            finalAttempt: true,
        });
        expect(logger.warn).toHaveBeenCalledWith(
            "Import attempt failed after the job changed",
            { jobId: "stale", error: { name: "unknown" } },
        );
    });
});
