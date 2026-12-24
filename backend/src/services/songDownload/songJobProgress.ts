import type { DownloadJob, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { asPlainObject } from "../../utils/plainObject";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    updateActiveDownload,
} from "../downloadJobStatus";

const MAX_MERGE_ATTEMPTS = 5;

type ProgressFields = Omit<
    Prisma.DownloadJobUpdateManyMutationInput,
    "metadata"
>;

/**
 * Merge progress into an active row. Two attempts of one job can overlap, so
 * each write merges into the stored metadata and never into an older copy.
 * Returns the new row, or null once the job has ended.
 */
export async function saveSongProgress(
    job: DownloadJob,
    patch: Prisma.InputJsonObject,
    fields: ProgressFields = {},
): Promise<DownloadJob | null> {
    for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt += 1) {
        const stored = await prisma.downloadJob.findUnique({
            where: { id: job.id, status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES } },
        });
        if (!stored) return null;
        const metadata = {
            ...asPlainObject(stored.metadata),
            ...patch,
        } as Prisma.JsonObject;
        if (
            await updateActiveDownload(
                stored,
                { ...fields, metadata },
                stored.metadata,
            )
        )
            return { ...stored, metadata };
    }
    throw new Error("Song job progress kept changing");
}
