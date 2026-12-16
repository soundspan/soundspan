import type { Job } from "bull";
import { z } from "zod";
import {
    genericImportJobRunner,
    RECOVERY_JOB_NAME,
    RUN_JOB_NAME,
    SAFE_FAILURE_MESSAGE,
} from "../../services/genericImportJobRunner";
import { importErrorSummary } from "../../services/playlistImportErrors";
import { logger } from "../../utils/logger";

const log = logger.child("GenericImportProcessor");

type ImportJob = Pick<
    Job<unknown>,
    "name" | "data" | "attemptsMade" | "opts" | "progress"
>;
const runPayloadSchema = z
    .object({
        jobId: z.string().trim().min(1).max(128),
    })
    .strict();
const recoveryPayloadSchema = z
    .object({
        trigger: z.enum(["startup", "repeat"]),
    })
    .strict();

/** Maximum number of generic imports claimed concurrently by one worker. */
export const GENERIC_IMPORT_WORKER_CONCURRENCY = 2;

function isFinalAttempt(job: ImportJob): boolean {
    const configuredAttempts = Math.max(1, job.opts.attempts ?? 1);
    return job.attemptsMade + 1 >= configuredAttempts;
}

async function processRunJob(job: ImportJob): Promise<void> {
    const parsed = runPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
        throw new Error("Invalid generic import queue payload");
    }
    try {
        await genericImportJobRunner.runJob(parsed.data.jobId, {
            retryFailures: true,
            finalAttempt: isFinalAttempt(job),
        });
    } catch {
        // Bull persists both the message and stack of a thrown error.
        throw new Error(SAFE_FAILURE_MESSAGE);
    }
}

async function processRecoveryJob(job: ImportJob): Promise<void> {
    const parsed = recoveryPayloadSchema.safeParse(job.data);
    if (!parsed.success) {
        throw new Error("Invalid generic import recovery payload");
    }
    try {
        await genericImportJobRunner.recoverActiveJobs();
    } catch (error) {
        log.error("Generic import recovery failed", {
            error: importErrorSummary(error),
        });
        throw new Error(SAFE_FAILURE_MESSAGE);
    }
}

/**
 * Validates and executes one generic-import queue operation.
 */
export async function processGenericImport(job: ImportJob): Promise<void> {
    await job.progress(0);
    if (job.name === RUN_JOB_NAME) {
        await processRunJob(job);
    } else if (job.name === RECOVERY_JOB_NAME) {
        await processRecoveryJob(job);
    } else {
        throw new Error("Unsupported generic import queue job");
    }
    await job.progress(100);
}

/**
 * Finalizes persisted state after Bull exhausts retry and stalled-job recovery.
 */
export async function finalizeGenericImportQueueFailure(
    job: Pick<Job<unknown>, "name" | "data" | "getState">,
    error: unknown,
): Promise<void> {
    if (job.name !== RUN_JOB_NAME) {
        return;
    }
    const parsed = runPayloadSchema.safeParse(job.data);
    if (!parsed.success || (await job.getState()) !== "failed") {
        return;
    }
    await genericImportJobRunner.finalizeQueueFailure(parsed.data.jobId, error);
}
