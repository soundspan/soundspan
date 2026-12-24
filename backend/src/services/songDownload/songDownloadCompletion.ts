import type { DownloadJob, Prisma } from "@prisma/client";
import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";
import { updateActiveDownload } from "../downloadJobStatus";
import { requestLibraryFileScan } from "../libraryFileScan";
import type { SongFile } from "./songFile";

const log = logger.child("SongDownloadCompletion");

/**
 * Finish a song whose file is in the library: index only that file, then
 * complete the row while it is still active. A failed scan request leaves the
 * row active, and the retry resumes here without downloading again.
 */
export async function completeSongDownload(
    job: DownloadJob,
    file: SongFile,
): Promise<void> {
    await requestLibraryFileScan(
        job.userId,
        [file.relativePath],
        "song-download",
    );
    const completed = await updateActiveDownload(job, {
        status: "completed",
        completedAt: new Date(),
        error: null,
        metadata: {
            ...asPlainObject(job.metadata),
            ...file,
            statusText: file.existingFile ? "Already in library" : "Downloaded",
        } as Prisma.InputJsonObject,
    });
    if (!completed)
        log.debug("Song completion raced a job transition", { jobId: job.id });
}
