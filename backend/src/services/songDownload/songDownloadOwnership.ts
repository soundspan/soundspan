import { Prisma } from "@prisma/client";
import { asPlainObject } from "../../utils/plainObject";

/** Persisted owner value for rows managed by the song-download queue. */
export const SONG_DOWNLOAD_QUEUE_OWNER = "song-download-queue" as const;

/** Bull job name for one song download on the song-download queue. */
export const SONG_DOWNLOAD_JOB_NAME = "song-download";

/** Build the stable Bull identity for one persisted song download. */
export function songDownloadQueueJobId(jobId: string): string {
    return `songdl:${jobId}`;
}

/**
 * Select jobs that the song queue does not own. Only that queue may end its
 * jobs, because one can hold a library file under a private name. The explicit
 * null checks keep rows without metadata or without a queue.
 */
export function notSongDownloadQueueOwned(): Prisma.DownloadJobWhereInput {
    const path = ["queuedVia"];
    return {
        OR: [
            { metadata: { equals: Prisma.DbNull } },
            { metadata: { path, equals: Prisma.AnyNull } },
            { NOT: { metadata: { path, equals: SONG_DOWNLOAD_QUEUE_OWNER } } },
        ],
    };
}

/** Return whether persisted metadata assigns lifecycle ownership to the queue. */
export function isSongDownloadQueueOwned(metadata: unknown): boolean {
    return asPlainObject(metadata).queuedVia === SONG_DOWNLOAD_QUEUE_OWNER;
}
