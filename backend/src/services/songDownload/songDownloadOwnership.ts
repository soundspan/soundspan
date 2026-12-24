import { asPlainObject } from "../../utils/plainObject";

/** Persisted owner value for rows managed by the song-download queue. */
export const SONG_DOWNLOAD_QUEUE_OWNER = "song-download-queue" as const;

/** Bull job name for one song download on the song-download queue. */
export const SONG_DOWNLOAD_JOB_NAME = "song-download";

/** Build the stable Bull identity for one persisted song download. */
export function songDownloadQueueJobId(jobId: string): string {
    return `songdl:${jobId}`;
}

/** Return whether persisted metadata assigns lifecycle ownership to the queue. */
export function isSongDownloadQueueOwned(metadata: unknown): boolean {
    return asPlainObject(metadata).queuedVia === SONG_DOWNLOAD_QUEUE_OWNER;
}
