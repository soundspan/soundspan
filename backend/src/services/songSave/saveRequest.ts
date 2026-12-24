/** Store an automatic song request together with its download job. */
import type { Prisma } from "@prisma/client";
import { config } from "../../config";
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

/** Reason why the transaction created nothing. */
export type SaveRefusal = "already_saving" | "declined";

class SaveRefused extends Error {
    constructor(readonly refusal: SaveRefusal) {
        super(refusal);
    }
}

/**
 * Look at the song's requests again inside the transaction. Only one active job
 * per song exists, so no other save can pass this check at the same time.
 */
async function refuseSettledSong(
    transaction: Prisma.TransactionClient,
    key: string,
): Promise<void> {
    const cooldownsEnabled = config.requests.deniedCooldownDays > 0;
    const settled = await transaction.musicRequest.findFirst({
        where: {
            rgMbid: key,
            origin: "play",
            OR: [
                { status: { in: ["pending", "approved", "fulfilled"] } },
                ...(cooldownsEnabled
                    ? [{ status: "denied", cooldownUntil: { gt: new Date() } }]
                    : []),
            ],
        },
        select: { status: true },
    });
    if (settled)
        throw new SaveRefused(
            settled.status === "denied" ? "declined" : "already_saving",
        );
}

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
    if (duplicate) throw new SaveRefused("already_saving");
    await refuseSettledSong(transaction, key);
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
 * Create the request and its download job, or neither. Reports why nothing was
 * created when the song was settled after the earlier checks.
 */
export async function createSongSave(
    request: SongSaveRequest,
): Promise<{ jobId: string } | { refusal: SaveRefusal }> {
    try {
        const jobId = await prisma.$transaction((transaction) =>
            createRows(transaction, request),
        );
        return { jobId };
    } catch (error) {
        if (error instanceof SaveRefused) return { refusal: error.refusal };
        if (isP2002(error)) return { refusal: "already_saving" };
        throw error;
    }
}
