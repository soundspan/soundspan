import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { genericImportQueue } from "../workers/queues";
import {
    importJobStore,
    ImportSupersededError,
    ACTIVE_IMPORT_JOBS,
} from "./importJobStore";
import { importErrorSummary } from "./playlistImportErrors";
import { playlistImportService } from "./playlistImportService";

const log = logger.child("GenericImportJobRunner");
/** Bull job for a single persisted playlist import. */
export const RUN_JOB_NAME = "generic-import-run";
/** Bull job for the startup or scheduled import sweep. */
export const RECOVERY_JOB_NAME = "generic-import-recover";
const RECOVERY_BATCH_SIZE = 100;
const RECOVERY_INTERVAL_MS = 60_000;
/** Safe to retain in both the import store and Bull retry history. */
export const SAFE_FAILURE_MESSAGE = "Generic import job failed";

interface RunJobOptions {
    retryFailures?: boolean;
    finalAttempt?: boolean;
}

/**
 * Queue-backed execution runner for persisted generic import jobs.
 */
export class GenericImportJobRunner {
    /**
     * Supervises durable queue insertion for an API-created import job.
     */
    enqueue(jobId: string): void {
        void this.enqueuePersistedJob(jobId).catch((error) => {
            log.error("Failed to enqueue persisted import job", {
                jobId,
                error: importErrorSummary(error),
            });
        });
    }

    /**
     * Registers startup and periodic recovery sweeps in the durable queue.
     */
    async registerRecoveryJobs(): Promise<void> {
        await genericImportQueue.isReady();
        const startupRegistration = genericImportQueue.add(
            RECOVERY_JOB_NAME,
            { trigger: "startup" },
            {
                jobId: "generic-import-recovery:startup",
                removeOnComplete: true,
                removeOnFail: true,
            },
        );
        const repeatRegistration = genericImportQueue.add(
            RECOVERY_JOB_NAME,
            { trigger: "repeat" },
            {
                jobId: "generic-import-recovery:repeat",
                repeat: { every: RECOVERY_INTERVAL_MS },
                removeOnComplete: true,
                removeOnFail: 10,
            },
        );
        await Promise.all([startupRegistration, repeatRegistration]);
    }

    /**
     * Requeues one bounded batch of persisted active jobs after delivery gaps or restarts.
     */
    async recoverActiveJobs(): Promise<number> {
        const jobs = await prisma.importJob.findMany({
            where: ACTIVE_IMPORT_JOBS,
            orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
            select: { id: true },
            take: RECOVERY_BATCH_SIZE,
        });

        let recoveredCount = 0;
        for (
            let index = 0;
            index < jobs.length && index < RECOVERY_BATCH_SIZE;
            index += 1
        ) {
            const job = jobs[index];
            if (job) {
                await this.enqueuePersistedJob(job.id);
                recoveredCount += 1;
            }
        }

        if (recoveredCount > 0) {
            log.info("Recovered persisted import jobs", {
                count: recoveredCount,
            });
        }
        return recoveredCount;
    }

    /**
     * Executes an import job and exposes failures to Bull while retries remain.
     */
    async runJob(jobId: string, options: RunJobOptions = {}): Promise<void> {
        let updatedAt: Date | undefined;
        try {
            const job = await importJobStore.startResolution(jobId);
            if (!job) return;
            updatedAt = job.updatedAt;
            const preview = await playlistImportService.previewImport(
                job.userId,
                job.sourceUrl,
            );
            const revision = await importJobStore.stagePlaylist(job, preview);
            if (!revision) return;
            updatedAt = revision.updatedAt;
            await playlistImportService.importPlaylist(
                job.userId,
                preview,
                job.requestedPlaylistName ?? undefined,
                revision,
            );
        } catch (error) {
            if (error instanceof ImportSupersededError) return;
            if (!updatedAt) {
                log.error("Failed to start import", {
                    jobId,
                    error: importErrorSummary(error),
                });
                throw error;
            }
            await this.handleExecutionFailure(jobId, updatedAt, error, options);
        }
    }

    /**
     * Marks a persisted job failed when Bull exhausts lease or processor recovery.
     */
    async finalizeQueueFailure(jobId: string, error: unknown): Promise<void> {
        const failed = await importJobStore.failJob(
            jobId,
            SAFE_FAILURE_MESSAGE,
        );
        if (!failed) return;
        log.error("Import queue exhausted recovery", {
            jobId,
            error: importErrorSummary(error),
        });
    }

    private async enqueuePersistedJob(jobId: string): Promise<void> {
        if (!jobId.trim()) {
            throw new Error("Generic import job id is required");
        }
        const existingJob = await genericImportQueue.getJob(jobId);
        if (existingJob) {
            const state = await existingJob.getState();
            if (state === "failed" || state === "completed") {
                await this.finalizeQueueFailure(
                    jobId,
                    new Error(`Queue job is terminal in state ${state}`),
                );
            }
            return;
        }
        await genericImportQueue.add(RUN_JOB_NAME, { jobId }, { jobId });
    }

    private async handleExecutionFailure(
        jobId: string,
        updatedAt: Date,
        error: unknown,
        options: RunJobOptions,
    ): Promise<void> {
        const details = { jobId, error: importErrorSummary(error) };
        if (options.retryFailures && options.finalAttempt === false) {
            log.warn("Import job attempt failed; queue retry remains", details);
            throw error;
        }
        const failed = await importJobStore.failJob(
            jobId,
            SAFE_FAILURE_MESSAGE,
            updatedAt,
        );
        if (!failed) {
            log.warn("Import attempt failed after the job changed", details);
            return;
        }
        log.error("Import job failed", details);
        if (options.retryFailures) throw error;
    }
}

/** Shared queue-backed runner used by import routes and workers. */
export const genericImportJobRunner = new GenericImportJobRunner();
