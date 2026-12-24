/** Store an automatic song request together with its download job. */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { createSongDownloadJob } from "../songDownload/songDownloadJobs";
import { type SongTarget, songKey } from "../songDownload/songKey";
import type { SongUpgradeTarget } from "../songDownload/songUpgradeTarget";

/** Everything needed to save one song for one listener. */
export interface SongSaveRequest {
    listenerId: string;
    /** Administrator who owns the download. */
    ownerId: string;
    target: SongTarget;
    song: { title: string; artist: string; album: string | null };
    upgrade: SongUpgradeTarget | null;
}

class AlreadySaving extends Error {}

function isP2002(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
    );
}

async function createRows(
    transaction: Prisma.TransactionClient,
    { listenerId, ownerId, target, song, upgrade }: SongSaveRequest,
): Promise<string> {
    const key = songKey(target);
    const { job, duplicate } = await createSongDownloadJob(
        {
            userId: ownerId,
            target,
            songTitle: song.title,
            artistName: song.artist,
            albumTitle: song.album ?? undefined,
            automatic: true,
            hidden: true,
            upgrade: upgrade ?? undefined,
        },
        transaction,
    );
    if (duplicate) throw new AlreadySaving();
    // Only one active job per song exists, so this check now has no rival. It
    // catches a save that another worker finished after our earlier look.
    const existing = await transaction.musicRequest.findFirst({
        where: {
            rgMbid: key,
            origin: "play",
            status: { in: ["pending", "approved", "fulfilled"] },
        },
        select: { id: true },
    });
    if (existing) throw new AlreadySaving();
    await transaction.musicRequest.create({
        data: {
            userId: listenerId,
            type: "track",
            origin: "play",
            status: "approved",
            rgMbid: key,
            trackTitle: song.title,
            artistName: song.artist,
            albumTitle: song.album ?? "Unknown Album",
            reviewedAt: new Date(),
            downloadJobId: job.id,
        },
    });
    return job.id;
}

/**
 * Create the request and its download job, or neither. Returns the job id, or
 * null when the song is already being saved or was saved meanwhile.
 */
export async function createSongSave(
    request: SongSaveRequest,
): Promise<string | null> {
    try {
        return await prisma.$transaction((transaction) =>
            createRows(transaction, request),
        );
    } catch (error) {
        if (error instanceof AlreadySaving || isP2002(error)) return null;
        throw error;
    }
}
