/** End a song job that the queue has given up on. */
import type { DownloadJob } from "@prisma/client";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { ACTIVE_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";
import { releaseClaims } from "../songUpgrade/retireYoutubeCopy";
import { SongDownloadError } from "./songDownloadError";
import { isSongDownloadQueueOwned } from "./songDownloadOwnership";
import { saveSongProgress } from "./songJobProgress";
import { readUpgradeTarget } from "./songUpgradeTarget";

/** Load a job that the song queue still has to finish. */
export async function loadActiveSongJob(
    jobId: string,
): Promise<DownloadJob | null> {
    const job = await prisma.downloadJob.findUnique({
        where: {
            id: jobId,
            type: "track",
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
        },
    });
    return job && isSongDownloadQueueOwned(job.metadata) ? job : null;
}

/**
 * Mark an active job failed with a safe message. Library files that the job
 * holds under private names become visible first. When that fails, this throws
 * and leaves the row active, so the recovery sweep tries again.
 */
export async function failSongDownload(
    jobId: string,
    error?: unknown,
): Promise<void> {
    const job = await loadActiveSongJob(jobId);
    if (!job) return;
    const target = readUpgradeTarget(job.metadata);
    if (target)
        await releaseClaims({ job, target, musicPath: config.music.musicPath });
    await saveSongProgress(
        job,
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
