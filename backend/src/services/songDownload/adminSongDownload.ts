import type { DownloadJob } from "@prisma/client";
import { prisma } from "../../utils/db";
import { asPlainObject } from "../../utils/plainObject";
import { retryableJob } from "../download/retryJob";
import { createSongDownloadJob } from "./songDownloadJobs";
import { enqueueSongDownloadInBackground } from "./songDownloadQueueService";
import { parseSongKey } from "./songKey";

/** Drop the placeholder that remote track rows hold before a metadata refresh. */
function knownName(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const name = value.trim();
    return name && name.toLowerCase() !== "unknown" ? name : undefined;
}

/** Queue one TIDAL song that an admin chose. It may refresh an existing file. */
export async function queueAdminTidalSong(
    userId: string,
    tidalTrackId: number,
): Promise<"queued" | "already-queued"> {
    const track = await prisma.trackTidal.findUnique({
        where: { tidalId: tidalTrackId },
        select: { title: true, artist: true, album: true },
    });
    const { job, duplicate } = await createSongDownloadJob({
        userId,
        target: { provider: "tidal", trackId: tidalTrackId },
        songTitle: knownName(track?.title),
        artistName: knownName(track?.artist),
        albumTitle: knownName(track?.album),
        automatic: false,
    });
    if (duplicate) return "already-queued";
    enqueueSongDownloadInBackground(job.id);
    return "queued";
}

/**
 * Queue a failed song again and dismiss the failed row. The new job keeps the
 * file rules of the failed one. Returns null when its target is unreadable.
 */
export async function retrySongDownload(
    prior: DownloadJob,
    userId: string,
): Promise<{ jobId: string } | null> {
    const target = parseSongKey(prior.targetMbid);
    if (!target) return null;
    const metadata = asPlainObject(prior.metadata);
    const { job, duplicate } = await createSongDownloadJob({
        userId,
        target,
        songTitle: knownName(metadata.songTitle),
        artistName: knownName(metadata.artistName),
        albumTitle: knownName(metadata.albumTitle),
        automatic: metadata.automatic !== false,
    });
    if (!duplicate) enqueueSongDownloadInBackground(job.id);
    // Dismiss the old row last, so a rejected retry never hides it.
    await prisma.downloadJob.updateMany({
        where: retryableJob(prior.id, userId),
        data: { cleared: true },
    });
    return { jobId: job.id };
}
