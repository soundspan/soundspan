import type { DownloadJob } from "@prisma/client";
import type { Job } from "bull";
import { z } from "zod";
import { config } from "../../config";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    markDownloadAttemptStarted,
} from "../../services/downloadJobStatus";
import { completeSongDownload } from "../../services/songDownload/songDownloadCompletion";
import {
    providerDiagnostic,
    SongDownloadError,
} from "../../services/songDownload/songDownloadError";
import { isSongDownloadQueueOwned } from "../../services/songDownload/songDownloadOwnership";
import {
    libraryRelativePath,
    readRecordedSongFile,
    type SongFile,
} from "../../services/songDownload/songFile";
import { saveSongProgress } from "../../services/songDownload/songJobProgress";
import {
    parseSongKey,
    type SongTarget,
} from "../../services/songDownload/songKey";
import { downloadSong } from "../../services/songDownload/songProviderDownload";
import { readUpgradeTarget } from "../../services/songDownload/songUpgradeTarget";
import { releaseClaims } from "../../services/songUpgrade/retireYoutubeCopy";
import { runSongUpgrade } from "../../services/songUpgrade/songUpgrade";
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

async function startAttempt(job: DownloadJob): Promise<DownloadJob | null> {
    if (!(await markDownloadAttemptStarted(job))) return null;
    return saveSongProgress(
        job,
        { statusText: "Downloading" },
        { status: "processing" },
    );
}

async function downloadLibraryFile(
    target: SongTarget,
    automatic: boolean,
): Promise<SongFile> {
    const file = await downloadSong(target, { automatic });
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
    const target = parseSongKey(job.targetMbid);
    if (!target) throw new SongDownloadError("Song target is not valid", false);
    const upgrade = readUpgradeTarget(job.metadata);
    if (upgrade && target.provider === "tidal")
        return runSongUpgrade({
            job,
            trackId: target.trackId,
            target: upgrade,
        });
    // An attempt interrupted after its download must not fetch the song again.
    const recorded = readRecordedSongFile(job.metadata);
    // Only a download that an admin started may refresh an existing file.
    const automatic = asPlainObject(job.metadata).automatic !== false;
    const file = recorded ?? (await downloadLibraryFile(target, automatic));
    if (!recorded) await saveSongProgress(job, { ...file });
    // The file exists even if the row ended meanwhile, so it is still indexed.
    await completeSongDownload(job, file);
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

/** A failed job must not leave a library file under a private name. */
async function showHeldFiles(job: DownloadJob): Promise<void> {
    const target = readUpgradeTarget(job.metadata);
    if (!target) return;
    const { musicPath } = config.music;
    await releaseClaims({ job, target, musicPath }).catch((error: unknown) => {
        log.error("A held library file could not get its name back", {
            jobId: job.id,
            code: providerDiagnostic(error).code,
        });
    });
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
    await showHeldFiles(row);
    await saveSongProgress(
        row,
        { statusText: "Failed" },
        {
            status: "failed",
            error:
                error instanceof SongDownloadError
                    ? error.failure
                    : "Download failed",
            completedAt: new Date(),
        },
    );
}
