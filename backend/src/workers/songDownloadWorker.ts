/** Worker wiring for the song-download queue. */
import type Bull from "bull";
import { recordSongDownloadOutcome } from "../metrics";
import { SongDownloadError } from "../services/songDownload/songDownloadError";
import { SONG_DOWNLOAD_JOB_NAME } from "../services/songDownload/songDownloadOwnership";
import { recoverSongDownloads } from "../services/songDownload/songDownloadQueueService";
import { SONG_SAVE_JOB_NAME } from "../services/songSave/songSaveJob";
import { logger } from "../utils/logger";
import {
    finalizeSongDownloadFailure,
    processSongDownload,
} from "./processors/songDownloadProcessor";
import {
    processSongSave,
    settleSongSaveFailure,
} from "./processors/songSaveProcessor";
import {
    type QueueProcessorEventHandlers,
    registerQueueProcessorEvents,
} from "./queueEvents";
import { songDownloadQueue } from "./queues";

const log = logger.child("SongDownloadWorker");

/** Song-queue jobs that one worker process runs at a time, across all names. */
const SONG_DOWNLOAD_WORKER_CONCURRENCY = 1;

interface SongQueueJobKind {
    process: (job: Bull.Job<unknown>) => Promise<void>;
    completed: () => void;
    /** Runs for every failed attempt. `exhausted` is true for the last one. */
    failed: (
        job: Bull.Job<unknown>,
        error: Error,
        exhausted: boolean,
    ) => Promise<void>;
}

async function settleSongDownloadFailure(
    job: Bull.Job<unknown>,
    error: Error,
    exhausted: boolean,
): Promise<void> {
    recordSongDownloadOutcome(exhausted ? "failed" : "retried");
    log.warn("Song download attempt failed", {
        queueJobId: job.id,
        exhausted,
        failure: error instanceof SongDownloadError ? error.failure : undefined,
        ...(error instanceof SongDownloadError ? error.diagnostic : {}),
    });
    if (exhausted) await finalizeSongDownloadFailure(job, error);
}

// Bull adds up the concurrency of every named processor, so the queue has one
// wildcard processor and dispatches by job name here.
const SONG_QUEUE_JOB_KINDS: Readonly<Record<string, SongQueueJobKind>> = {
    [SONG_SAVE_JOB_NAME]: {
        process: processSongSave,
        completed: () => undefined,
        failed: settleSongSaveFailure,
    },
    [SONG_DOWNLOAD_JOB_NAME]: {
        process: processSongDownload,
        completed: () => recordSongDownloadOutcome("completed"),
        failed: settleSongDownloadFailure,
    },
};

async function processSongQueueJob(job: Bull.Job<unknown>): Promise<void> {
    const kind = SONG_QUEUE_JOB_KINDS[job.name];
    if (!kind) throw new Error(`Unknown song-download job "${job.name}"`);
    await kind.process(job);
}

async function settleFailedAttempt(
    job: Bull.Job<unknown>,
    error: Error,
): Promise<void> {
    const exhausted = (await job.getState()) === "failed";
    await SONG_QUEUE_JOB_KINDS[job.name]?.failed(job, error, exhausted);
}

function handleFailedAttempt(
    job: Bull.Job<unknown> | undefined,
    error: Error,
): void {
    if (!job) {
        log.error("Song download queue failure had no job");
        return;
    }
    void settleFailedAttempt(job, error).catch(() => {
        // The recovery sweep finalizes the row from the retained Bull job.
        log.error("Failed to settle a song download queue failure", {
            queueJobId: job.id,
        });
    });
}

/** Register the song-download processor and its queue events. */
export function startSongDownloadWorker(
    record: QueueProcessorEventHandlers["record"],
): void {
    songDownloadQueue.process(
        "*",
        SONG_DOWNLOAD_WORKER_CONCURRENCY,
        processSongQueueJob,
    );
    registerQueueProcessorEvents<unknown>(songDownloadQueue, "song-download", {
        record,
        completed: (job) => SONG_QUEUE_JOB_KINDS[job.name]?.completed(),
        failed: handleFailedAttempt,
    });
    songDownloadQueue.on("stalled", (job) => {
        if (job.name === SONG_DOWNLOAD_JOB_NAME)
            recordSongDownloadOutcome("retried");
    });
}

/** Settle song downloads that Bull lost. Runs inside the recovery cycle. */
export async function runSongDownloadRecovery(): Promise<void> {
    const recovered = await recoverSongDownloads();
    if (recovered > 0) log.info("Recovered song downloads", { recovered });
}

/** Drain the active song download while its failure listener still runs. */
export async function stopSongDownloadWorker(): Promise<void> {
    await songDownloadQueue.close();
    songDownloadQueue.removeAllListeners();
}
