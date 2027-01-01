/** Validate album receipts against the isolated YouTube Music sidecar registry. */
import { z } from "zod";
import { asPlainObject } from "../../utils/plainObject";
import type {
    YtAlbumDownloadJobStatus,
    YtDownloadJobStart,
} from "../youtubeDownload";

const jobIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
const browseIdSchema = z
    .string()
    .min(1)
    .refine((value) => value.trim() === value);
const receiptSchema = z.object({
    job_id: jobIdSchema,
    status: z.enum([
        "queued",
        "processing",
        "downloading",
        "completed",
        "failed",
        "cancelled",
    ]),
});
const count = z.number().int().nonnegative();
const snapshotSchema = receiptSchema.extend({
    browse_id: browseIdSchema,
    progress_pct: z.number().min(0).max(100),
    total_tracks: count,
    downloaded: count,
    failed: count,
    album_title: z.string(),
    album_artist: z.string(),
    errors: z.array(z.object({
        video_id: z.string(),
        title: z.string(),
        track_no: z.number().int().positive().optional(),
    })),
    created_at: z.number().nonnegative(),
});

/** A malformed or unrelated snapshot is a permanent failure for this watch. */
export class InvalidYoutubeAlbum extends Error {}

/** A persisted transfer can be polled by ID. Only a full binding supports a stop. */
export interface YoutubeAlbumReceipt {
    jobId: string;
    browseId?: string;
}

/** Pin redeliveries to YouTube even when an interrupted submission lacks its receipt. */
export function hasYoutubeAlbumAttempt(value: unknown): boolean {
    const metadata = asPlainObject(value);
    return (
        metadata.currentSource === "youtube" &&
        (metadata.youtubeAlbumJobId !== undefined ||
            metadata.youtubeAlbumBrowseId !== undefined)
    );
}

/** A saved transfer ID lets the queue resume polling after a local failure. */
export function hasYoutubeAlbumReceipt(value: unknown): boolean {
    const metadata = asPlainObject(value);
    return (
        metadata.currentSource === "youtube" &&
        jobIdSchema.safeParse(metadata.youtubeAlbumJobId).success
    );
}

/** Resume an exact saved job or fail closed when submission is unconfirmed. */
export function resumeYoutubeAlbum(
    metadata: Record<string, unknown>,
): YoutubeAlbumReceipt | null {
    if (!hasYoutubeAlbumAttempt(metadata)) return null;
    const parsed = jobIdSchema.safeParse(metadata.youtubeAlbumJobId);
    if (!parsed.success)
        throw new InvalidYoutubeAlbum("Unconfirmed YouTube album submission");
    const browseId = metadata.youtubeAlbumBrowseId;
    return {
        jobId: parsed.data,
        browseId:
            browseId === undefined ? undefined : requireBrowseId(browseId),
    };
}

/** Reject a malformed registry identifier before constructing a provider path. */
export function albumTransferPath(jobId: string): string {
    if (!jobIdSchema.safeParse(jobId).success)
        throw new InvalidYoutubeAlbum("Invalid YouTube album job ID");
    return `/yt/download/album/${jobId}`;
}

/** Validate the exact album identifier used for submission and verification. */
export function requireBrowseId(value: unknown): string {
    const parsed = browseIdSchema.safeParse(value);
    if (!parsed.success)
        throw new InvalidYoutubeAlbum("Invalid YouTube album browse ID");
    return parsed.data;
}

/** Parse the provider-owned job identifier returned by the start endpoint. */
export function readAlbumReceipt(data: unknown): YtDownloadJobStart {
    const parsed = receiptSchema.safeParse(data);
    if (!parsed.success)
        throw new InvalidYoutubeAlbum("Invalid YouTube album receipt");
    return { jobId: parsed.data.job_id, status: parsed.data.status };
}

function consistentCounts(snapshot: z.infer<typeof snapshotSchema>): boolean {
    const settled = snapshot.downloaded + snapshot.failed;
    if (settled > snapshot.total_tracks) return false;
    if (snapshot.status !== "completed") return true;
    return snapshot.downloaded > 0 && settled === snapshot.total_tracks;
}

/** Require a matching provider job and album. Never relay sidecar error text. */
export function readAlbumSnapshot(
    data: unknown,
    jobId: string,
    browseId?: string,
): YtAlbumDownloadJobStatus {
    const parsed = snapshotSchema.safeParse(data);
    if (
        !parsed.success ||
        parsed.data.job_id !== jobId ||
        (browseId !== undefined && parsed.data.browse_id !== browseId) ||
        !consistentCounts(parsed.data)
    )
        throw new InvalidYoutubeAlbum("Invalid YouTube album status");
    const snapshot = parsed.data;
    return {
        jobId,
        browseId: snapshot.browse_id,
        status: snapshot.status,
        progressPct: snapshot.progress_pct,
        albumTitle: snapshot.album_title,
        albumArtist: snapshot.album_artist,
        totalTracks: snapshot.total_tracks,
        downloaded: snapshot.downloaded,
        failed: snapshot.failed,
        errors: snapshot.errors.map((entry) => ({
            videoId: entry.video_id,
            title: entry.title,
            trackNo: entry.track_no,
            error: "Track download failed",
        })),
        error: snapshot.status === "failed" ? "Album download failed" : null,
        createdAt: snapshot.created_at,
    };
}
