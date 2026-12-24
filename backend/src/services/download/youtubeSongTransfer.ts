/** Validate single-song replies from the YouTube Music download sidecar. */
import { z } from "zod";
import { asPlainObject } from "../../utils/plainObject";
import { existingFileSchema, type SongFile } from "../songDownload/songFile";
import { OutdatedSidecarError } from "./outdatedSidecar";
import type {
    YtDownloadJobStart,
    YtDownloadStatusSnapshot,
} from "../youtubeDownload";

const transferState = z.enum([
    "queued",
    "processing",
    "downloading",
    "completed",
    "failed",
    "cancelled",
]);
const optional = <Schema extends z.ZodType>(schema: Schema) =>
    schema.nullish().transform((value) => value ?? null);

const songSchema = z.object({
    video_id: z.string().min(1),
    title: z.string().min(1),
    artists: z.array(z.string()),
    album_browse_id: z.string().min(1),
    album_title: z.string().min(1),
    album_artist: optional(z.string()),
    year: optional(z.union([z.string(), z.number().transform(String)])),
    track_number: optional(z.number().int()),
    duration: optional(z.number().nonnegative()),
});
const receiptSchema = z.object({
    job_id: z.string().min(1),
    status: transferState,
});
const snapshotSchema = receiptSchema.extend({
    video_id: z.string(),
    progress_pct: z.number().min(0).max(100),
    relative_path: optional(z.string().min(1)),
    existing_file: existingFileSchema,
    title: optional(z.string()),
    error: optional(z.string()),
    created_at: optional(z.number().nonnegative()),
});

const refusalSchema = z.enum(["not_a_catalog_song", "no_safe_publish"]);

/**
 * Why a repeated transfer cannot succeed: the video is not a song on a public
 * album, or the music folder cannot take a new file without risking an
 * existing one.
 */
export type SongTransferRefusal = z.infer<typeof refusalSchema>;

/** A malformed or unrelated song reply is permanent for the current watch. */
export class InvalidYoutubeSong extends Error {}

/** One song on a public YouTube Music album. */
export interface YtSong {
    videoId: string;
    title: string;
    artists: string[];
    albumBrowseId: string;
    albumTitle: string;
    albumArtist: string | null;
    year: string | null;
    trackNumber: number | null;
    /** Seconds. */
    duration: number | null;
}

/** Status of one song transfer in the sidecar. */
export interface YtSongDownloadJobStatus extends YtDownloadStatusSnapshot {
    jobId: string;
    videoId: string;
    /** Set once the song is in the library, relative to the music folder. */
    relativePath: string | null;
    existingFile: SongFile["existingFile"];
    title: string | null;
    /** Set on a failed transfer that must not be retried. */
    refusal: SongTransferRefusal | null;
    createdAt: number | null;
}

/** The sidecar names this reason when it knows songs and this is not one. */
export function isNotACatalogSong(error: unknown): boolean {
    const { status, data } = asPlainObject(asPlainObject(error).response);
    return status === 404 && asPlainObject(data).error === "not_a_catalog_song";
}

/** Any other 404 on a song route comes from a sidecar without that route. */
export function outdatedSongSidecar(
    error: unknown,
): OutdatedSidecarError | null {
    const { status } = asPlainObject(asPlainObject(error).response);
    return status === 404 && !isNotACatalogSong(error)
        ? new OutdatedSidecarError("YouTube Music")
        : null;
}

/** Parse the catalog entry of the requested song. */
export function readSong(data: unknown, videoId: string): YtSong {
    const parsed = songSchema.safeParse(data);
    if (!parsed.success || parsed.data.video_id !== videoId)
        throw new InvalidYoutubeSong("Invalid YouTube song");
    const song = parsed.data;
    return {
        videoId,
        title: song.title,
        artists: song.artists,
        albumBrowseId: song.album_browse_id,
        albumTitle: song.album_title,
        albumArtist: song.album_artist,
        year: song.year,
        trackNumber: song.track_number,
        duration: song.duration,
    };
}

/** Parse the transfer identifier returned by the start endpoint. */
export function readSongReceipt(data: unknown): YtDownloadJobStart {
    const parsed = receiptSchema.safeParse(data);
    if (!parsed.success)
        throw new InvalidYoutubeSong("Invalid YouTube song receipt");
    return { jobId: parsed.data.job_id, status: parsed.data.status };
}

/** Parse the status of the requested song. A finished song has a path. */
export function readSongSnapshot(
    data: unknown,
    jobId: string,
    videoId: string,
): YtSongDownloadJobStatus {
    const parsed = snapshotSchema.safeParse(data);
    if (
        !parsed.success ||
        parsed.data.job_id !== jobId ||
        parsed.data.video_id !== videoId ||
        (parsed.data.status === "completed" &&
            parsed.data.relative_path === null)
    )
        throw new InvalidYoutubeSong("Invalid YouTube song status");
    const { error: reason, ...snapshot } = parsed.data;
    const failed = snapshot.status === "failed";
    const refusal = refusalSchema.safeParse(reason);
    return {
        jobId,
        videoId,
        status: snapshot.status,
        progressPct: snapshot.progress_pct,
        relativePath: snapshot.relative_path,
        existingFile: snapshot.existing_file,
        title: snapshot.title,
        refusal: failed && refusal.success ? refusal.data : null,
        // Never relay sidecar error text.
        error: failed ? "Song download failed" : null,
        createdAt: snapshot.created_at,
    };
}
