import type { DownloadJob, Prisma } from "@prisma/client";
import type { Job } from "bull";
import { z } from "zod";
import { config } from "../../config";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    markDownloadAttemptStarted,
    updateActiveDownload,
} from "../../services/downloadJobStatus";
import { completeSongDownload } from "../../services/songDownload/songDownloadCompletion";
import { SongDownloadError } from "../../services/songDownload/songDownloadError";
import { isSongDownloadQueueOwned } from "../../services/songDownload/songDownloadOwnership";
import {
    libraryRelativePath,
    readRecordedSongFile,
    type SongFile,
} from "../../services/songDownload/songFile";
import { parseSongKey } from "../../services/songDownload/songKey";
import { downloadSong } from "../../services/songDownload/songProviderDownload";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";

const log = logger.child("SongDownloadProcessor");
const payloadSchema = z.object({ jobId: z.string().min(1) });

async function loadActiveSongJob(jobId: string): Promise<DownloadJob | null> {
    const job = await prisma.downloadJob.findUnique({
        where: {
            id: jobId,
            type: "track",
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
        },
    });
    return job && isSongDownloadQueueOwned(job.metadata) ? job : null;
}

/** Merge progress into the row. Returns the updated row, or null once ended. */
async function saveProgress(
    job: DownloadJob,
    patch: Prisma.InputJsonObject,
    status?: "processing",
): Promise<DownloadJob | null> {
    const metadata = {
        ...asPlainObject(job.metadata),
        ...patch,
    } as Prisma.JsonObject;
    const saved = await updateActiveDownload(job, {
        ...(status ? { status } : {}),
        metadata,
    });
    return saved ? { ...job, metadata } : null;
}

async function startAttempt(job: DownloadJob): Promise<DownloadJob | null> {
    if (!(await markDownloadAttemptStarted(job))) return null;
    return saveProgress(job, { statusText: "Downloading" }, "processing");
}

async function downloadLibraryFile(job: DownloadJob): Promise<SongFile> {
    const target = parseSongKey(job.targetMbid);
    if (!target) throw new SongDownloadError("Song target is not valid", false);
    // Only a download that an admin started may refresh an existing file.
    const automatic = asPlainObject(job.metadata).automatic !== false;
    const file = await downloadSong(target, { keepExistingFiles: automatic });
    const relativePath = libraryRelativePath(
        config.music.musicPath,
        file.relativePath,
    );
    if (!relativePath)
        throw new SongDownloadError(
            "Downloaded file is outside the music library",
            false,
        );
    return { ...file, relativePath };
}

async function runSongDownload(job: DownloadJob): Promise<void> {
    // An attempt interrupted after its download must not fetch the song again.
    const recorded = readRecordedSongFile(job.metadata);
    const file = recorded ?? (await downloadLibraryFile(job));
    const current = recorded ? job : await saveProgress(job, { ...file });
    // The file exists even if the row ended meanwhile, so it is still indexed.
    await completeSongDownload(current ?? job, file);
}

/** Download the song of one persisted job and add its file to the library. */
export async function processSongDownload(job: Job<unknown>): Promise<void> {
    const { jobId } = payloadSchema.parse(job.data);
    const row = await loadActiveSongJob(jobId);
    const started = row && (await startAttempt(row));
    if (!started) {
        log.info("Skipping a song download that is no longer active", {
            jobId,
        });
        return;
    }
    try {
        await runSongDownload(started);
    } catch (error) {
        // Bull must not repeat a request that the provider refused for good.
        if (error instanceof SongDownloadError && !error.retryable)
            await job.discard();
        throw error;
    }
}

/** Mark the row failed after Bull gives up on its song download. */
export async function finalizeSongDownloadFailure(
    job: Job<unknown>,
    error: unknown,
): Promise<void> {
    const payload = payloadSchema.safeParse(job.data);
    if (!payload.success) return;
    const row = await loadActiveSongJob(payload.data.jobId);
    if (!row) return;
    await updateActiveDownload(row, {
        status: "failed",
        error:
            error instanceof SongDownloadError
                ? error.failure
                : "Download failed",
        completedAt: new Date(),
        metadata: {
            ...asPlainObject(row.metadata),
            statusText: "Failed",
        } as Prisma.InputJsonObject,
    });
}
