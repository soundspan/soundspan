const mockError = jest.fn();
jest.mock("../../../utils/logger", () => ({
    logger: { child: () => ({ error: mockError }) },
}));

const mockRunJob = jest.fn();
const mockRecoverActiveJobs = jest.fn();
const mockFinalizeQueueFailure = jest.fn();

jest.mock("../../../services/genericImportJobRunner", () => ({
    RUN_JOB_NAME: "generic-import-run",
    RECOVERY_JOB_NAME: "generic-import-recover",
    SAFE_FAILURE_MESSAGE: "Generic import job failed",
    genericImportJobRunner: {
        runJob: mockRunJob,
        recoverActiveJobs: mockRecoverActiveJobs,
        finalizeQueueFailure: mockFinalizeQueueFailure,
    },
}));

import {
    finalizeGenericImportQueueFailure,
    processGenericImport,
} from "../genericImportProcessor";

function queueJob(name: string, data: unknown, attemptsMade = 0) {
    return {
        name,
        data,
        attemptsMade,
        opts: { attempts: 3 },
        progress: jest.fn().mockResolvedValue(undefined),
        getState: jest.fn(),
    };
}

describe("generic import queue processor", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRunJob.mockResolvedValue(undefined);
        mockRecoverActiveJobs.mockResolvedValue(0);
        mockFinalizeQueueFailure.mockResolvedValue(undefined);
    });

    it("executes a queued import and exposes whether Bull has retries left", async () => {
        const job = queueJob("generic-import-run", {
            jobId: "persisted-job-1",
        });

        await processGenericImport(job);

        expect(mockRunJob).toHaveBeenCalledWith("persisted-job-1", {
            retryFailures: true,
            finalAttempt: false,
        });
        expect(job.progress).toHaveBeenNthCalledWith(1, 0);
        expect(job.progress).toHaveBeenNthCalledWith(2, 100);
    });

    it("marks the last configured Bull attempt as final", async () => {
        const job = queueJob(
            "generic-import-run",
            { jobId: "persisted-job-final" },
            2,
        );

        await processGenericImport(job);

        expect(mockRunJob).toHaveBeenCalledWith("persisted-job-final", {
            retryFailures: true,
            finalAttempt: true,
        });
    });

    it.each([
        ["generic-import-run", { jobId: "persisted-job-1" }, mockRunJob],
        [
            "generic-import-recover",
            { trigger: "repeat" },
            mockRecoverActiveJobs,
        ],
    ] as const)(
        "keeps %s diagnostics out of queue failures",
        async (name, data, operation) => {
            operation.mockRejectedValueOnce(new Error("private-fixture"));
            const job = queueJob(name, data);
            await expect(processGenericImport(job)).rejects.toThrow(
                /^Generic import job failed$/,
            );
            expect(job.progress.mock.calls).toEqual([[0]]);
            if (operation === mockRecoverActiveJobs) {
                expect(mockError.mock.calls).toEqual([
                    [
                        "Generic import recovery failed",
                        { error: { name: "unknown" } },
                    ],
                ]);
            }
        },
    );

    it("rejects poison import payloads without invoking business logic", async () => {
        const job = queueJob("generic-import-run", {
            jobId: "",
            unexpected: "value",
        });

        await expect(processGenericImport(job)).rejects.toThrow(
            "Invalid generic import queue payload",
        );
        expect(mockRunJob).not.toHaveBeenCalled();
        expect(job.progress.mock.calls).toEqual([[0]]);
    });

    it("runs the bounded persisted-job recovery sweep", async () => {
        mockRecoverActiveJobs.mockResolvedValueOnce(12);
        const job = queueJob("generic-import-recover", { trigger: "repeat" });

        await processGenericImport(job);

        expect(mockRecoverActiveJobs).toHaveBeenCalledTimes(1);
        expect(mockRunJob).not.toHaveBeenCalled();
        expect(job.progress).toHaveBeenNthCalledWith(1, 0);
        expect(job.progress).toHaveBeenNthCalledWith(2, 100);
    });

    it("rejects unknown queue job names", async () => {
        const job = queueJob("unexpected-import-operation", {});

        await expect(processGenericImport(job)).rejects.toThrow(
            /^Unsupported generic import queue job$/,
        );
        expect(mockRunJob).not.toHaveBeenCalled();
        expect(mockRecoverActiveJobs).not.toHaveBeenCalled();
    });

    it("finalizes the persisted job only after Bull exhausts queue recovery", async () => {
        const error = new Error("job stalled more than allowable limit");
        const failedJob = queueJob("generic-import-run", {
            jobId: "persisted-stalled-job",
        });
        const delayedJob = queueJob("generic-import-run", {
            jobId: "persisted-retrying-job",
        });
        failedJob.getState.mockResolvedValue("failed");
        delayedJob.getState.mockResolvedValue("delayed");

        await finalizeGenericImportQueueFailure(delayedJob, error);
        await finalizeGenericImportQueueFailure(failedJob, error);

        expect(mockFinalizeQueueFailure).toHaveBeenCalledTimes(1);
        expect(mockFinalizeQueueFailure).toHaveBeenCalledWith(
            "persisted-stalled-job",
            error,
        );
    });
});
