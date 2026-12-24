/** Remember on the job which private names its old file can have. */
import type { DownloadJob } from "@prisma/client";
import { prisma } from "../../utils/db";
import { saveSongProgress } from "../songDownload/songJobProgress";
import {
    type FileClaim,
    type HeldYoutubeFiles,
    readHeldFiles,
} from "../songDownload/songUpgradeTarget";

/** Read the names that every attempt of the job has saved so far. */
export async function loadHeldFiles(jobId: string): Promise<HeldYoutubeFiles> {
    const row = await prisma.downloadJob.findUnique({
        where: { id: jobId },
        select: { metadata: true },
    });
    return readHeldFiles(row?.metadata);
}

/** Save a name in the hidden folder before the file moves there. */
export async function saveArchivePath(
    job: DownloadJob,
    archivePath: string,
): Promise<void> {
    await saveSongProgress(job, ({ metadata }) => ({
        archivePaths: [...readHeldFiles(metadata).archivePaths, archivePath],
    }));
}

/**
 * Save a private name before the file gets it, so a crash cannot lose the file.
 * False when the job has ended and nothing may be claimed any more.
 */
export async function saveClaim(
    job: DownloadJob,
    claim: FileClaim,
): Promise<boolean> {
    const saved = await saveSongProgress(job, ({ metadata }) => ({
        claims: [...readHeldFiles(metadata).claims, claim],
    }));
    return saved !== null;
}
