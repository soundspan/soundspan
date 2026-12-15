/** Restrict album stops to a server-created, unambiguous YouTube Music receipt. */
import type { DownloadJob } from "@prisma/client";
import { z } from "zod";
import { asPlainObject } from "../../utils/plainObject";
import { isAlbumDownloadQueueOwned } from "../albumDownloadQueueOwnership";
import { hasLidarrReference } from "./providerOwnership";
import {
    InvalidYoutubeAlbum,
    resumeYoutubeAlbum,
} from "./youtubeAlbumTransfer";

const stateSchema = z.object({
    jobId: z.string(),
    browseId: z.string(),
    attempt: z.uuid(),
    requestedAt: z.number().int().nonnegative(),
    phase: z.enum(["sending", "pending", "retry", "finished"]),
});

/** Opaque identity of one sidecar transfer on a specific album. */
export type AlbumStopTarget = { jobId: string; browseId: string };

function isLibraryTransfer(job: DownloadJob) {
    if (
        job.type !== "album" ||
        job.status !== "processing" ||
        !job.startedAt ||
        job.discoveryBatchId !== null
    )
        return false;
    if (hasLidarrReference(job) || !isAlbumDownloadQueueOwned(job.metadata))
        return false;
    const metadata = asPlainObject(job.metadata);
    return (
        (metadata.downloadType === undefined ||
            metadata.downloadType === "library") &&
        metadata.spotifyImportJobId === undefined &&
        metadata.tidalAlbumId === undefined &&
        metadata.tidalAlbumJobId === undefined
    );
}

/** Legacy receipts with no saved browse ID are read-only. Never infer a stop target. */
export function albumStopTarget(job: DownloadJob): AlbumStopTarget | null {
    if (!isLibraryTransfer(job)) return null;
    try {
        const receipt = resumeYoutubeAlbum(asPlainObject(job.metadata));
        if (!receipt?.browseId) return null;
        return { jobId: receipt.jobId, browseId: receipt.browseId };
    } catch (error) {
        if (error instanceof InvalidYoutubeAlbum) return null;
        throw error;
    }
}

/** Refuse a restarted worker, a replacement receipt or a different target. */
export function matchesAlbumStop(
    job: DownloadJob,
    target: AlbumStopTarget,
    original: Pick<DownloadJob, "targetMbid" | "startedAt">,
): boolean {
    const current = albumStopTarget(job);
    return Boolean(
        current &&
        current.jobId === target.jobId &&
        current.browseId === target.browseId &&
        job.targetMbid === original.targetMbid &&
        job.startedAt?.getTime() === original.startedAt?.getTime(),
    );
}

/** A new approval must never attach after a stop may have reached the provider. */
export function hasAlbumStop(value: unknown): boolean {
    return asPlainObject(value).youtubeAlbumStop !== undefined;
}

/** Read a stored attempt only if it belongs to this exact provider transfer. */
export function savedAlbumStop(job: DownloadJob, target: AlbumStopTarget) {
    const state = stateSchema.safeParse(
        asPlainObject(job.metadata).youtubeAlbumStop,
    );
    if (
        !state.success ||
        state.data.jobId !== target.jobId ||
        state.data.browseId !== target.browseId
    )
        return null;
    return state.data;
}

/** Stop requests share a deadline shorter than the browser's 15 second request timeout. */
export const ALBUM_STOP_TIMEOUT_MS = 10_000;

/** Offer a manual retry after an interrupted request. Accepted stops wait for the worker. */
export function albumStopAction(job: DownloadJob, now: number) {
    const target = albumStopTarget(job);
    if (!target) return "unavailable";
    if (!hasAlbumStop(job.metadata)) return "cancel";
    const saved = savedAlbumStop(job, target);
    if (!saved) return "unavailable";
    if (saved.phase === "pending" || saved.phase === "finished")
        return saved.phase;
    if (
        saved.phase === "retry" ||
        now - saved.requestedAt >= ALBUM_STOP_TIMEOUT_MS + 5000
    )
        return "retry";
    return "pending";
}
