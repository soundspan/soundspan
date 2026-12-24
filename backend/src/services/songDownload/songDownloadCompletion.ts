import type { DownloadJob, Prisma } from "@prisma/client";
import { logger } from "../../utils/logger";
import { requestLibraryFileScan } from "../libraryFileScan";
import type { SongFile } from "./songFile";
import { saveSongProgress } from "./songJobProgress";

const log = logger.child("SongDownloadCompletion");

/** Complete an active song row. A row that ended meanwhile stays as it is. */
export async function finishSongJob(
    job: DownloadJob,
    patch: Prisma.InputJsonObject & { statusText: string },
): Promise<void> {
    const completed = await saveSongProgress(job, patch, {
        status: "completed",
        completedAt: new Date(),
        error: null,
    });
    if (!completed)
        log.debug("Song completion raced a job transition", { jobId: job.id });
}

/** Ask the scan worker to index only one song file. */
export function requestSongScan(
    job: DownloadJob,
    relativePath: string,
): Promise<void> {
    return requestLibraryFileScan(job.userId, [relativePath], "song-download", {
        intoLibrary: true,
    });
}

/**
 * Finish a song whose file is in the library: index only that file, then
 * complete the row while it is still active. A failed scan request leaves the
 * row active, and the retry resumes here without downloading again.
 */
export async function completeSongDownload(
    job: DownloadJob,
    file: SongFile,
): Promise<void> {
    await requestSongScan(job, file.relativePath);
    await finishSongJob(job, {
        ...file,
        statusText: file.existingFile ? "Already in library" : "Downloaded",
    });
}
