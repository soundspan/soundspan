import type { DownloadJob } from "@prisma/client";
import { prisma } from "../../utils/db";
import { parseArtistAlbumSubject } from "../../utils/downloadSubject";
import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";
import { ALBUM_DOWNLOAD_QUEUE_OWNER } from "../albumDownloadQueueOwnership";
import { enqueueAlbumDownloadInBackground } from "../albumDownloadQueueService";
import { retrySongDownload } from "../songDownload/adminSongDownload";
import { isSongDownloadQueueOwned } from "../songDownload/songDownloadOwnership";
import { retryPendingTrack } from "./pendingTrackRetry";
import {
    SOULSEEK_INCOMPLETE_SEARCH,
    type AlbumBatchDownloadResult,
} from "../soulseek/albumFolderDownload";
import {
    completeSoulseekRetry,
    createRetryJob,
    failSoulseekRetry,
    retryableJob,
    superviseRetry,
    updateSoulseekRetry,
} from "./retryJob";

const log = logger.child("NotificationRetry");
type RetryResponse = {
    success: boolean;
    newJobId: string;
    error?: string | null;
};
type RetryError = { kind: "invalid" | "missing"; message: string };
type RetryResult = RetryError | RetryResponse;
type RetryIdentity = {
    userId: string;
    priorId: string;
    metadata: Record<string, unknown>;
};

// A fresh job keeps the album identity, never the prior provider session.
function retryMetadata(metadata: Record<string, unknown> | null) {
    const keys = [
        "albumTitle",
        "artistName",
        "artistMbid",
        "albumMbid",
        "downloadType",
        "rootFolderPath",
        "spotifyImportJobId",
    ] as const;
    const values: Record<string, string | number | boolean> = {};
    for (const key of keys) {
        const value = metadata?.[key];
        if (typeof value === "string") values[key] = value;
    }
    const expected = metadata?.expectedTracks;
    if (
        typeof expected === "number" &&
        Number.isSafeInteger(expected) &&
        expected > 0
    )
        values.expectedTracks = expected;
    if (metadata?.noFallback === true) values.noFallback = true;
    return values;
}

async function retryTrack({
    userId,
    priorId,
    metadata,
}: RetryIdentity): Promise<RetryResult> {
    const { playlistId, pendingTrackId } = metadata;
    if (
        typeof playlistId !== "string" ||
        !playlistId.trim() ||
        typeof pendingTrackId !== "string" ||
        !pendingTrackId.trim()
    ) {
        return {
            kind: "invalid",
            message: "Cannot retry: missing playlistId or pendingTrackId",
        };
    }
    const result = await retryPendingTrack({
        userId,
        priorId,
        playlistId,
        pendingTrackId,
    });
    if (result.kind === "denied")
        return { kind: "missing", message: "Playlist not found" };
    if (result.kind === "missing") return result;
    if (result.kind === "started")
        return { success: true, newJobId: result.jobId };
    return { success: false, newJobId: result.jobId, error: result.message };
}

type AlbumRetry = {
    artistName: string;
    albumTitle: string;
    userId: string;
    mbid: string;
    metadata: ReturnType<typeof retryMetadata>;
};

async function queueFallback(
    jobId: string,
    { artistName, albumTitle, metadata, mbid }: AlbumRetry,
): Promise<void> {
    if (!mbid || mbid.startsWith("retry_")) {
        return failSoulseekRetry(
            jobId,
            "No tracks found on Soulseek, no MBID for Lidarr fallback",
        );
    }
    const queued = await updateSoulseekRetry(jobId, {
        status: "pending",
        cleared: false,
        metadata: {
            ...metadata,
            retryAttempt: true,
            queuedVia: ALBUM_DOWNLOAD_QUEUE_OWNER,
            statusText: "Queued",
        },
    });
    if (!queued) return;
    enqueueAlbumDownloadInBackground({
        jobId,
        type: "album",
        mbid,
        subject: `${artistName} - ${albumTitle}`,
        artistName,
        albumTitle,
    });
}

function finishSpotifySearch(
    job: DownloadJob,
    album: AlbumRetry,
    result: AlbumBatchDownloadResult,
): Promise<void> {
    if (result.successful > 0)
        return completeSoulseekRetry(
            job,
            album.userId,
            "retry-spotify-import",
            {
                source: "soulseek",
                tracksDownloaded: result.successful,
                files: result.files,
            },
        );
    if (result.incompleteSearch)
        return failSoulseekRetry(job.id, SOULSEEK_INCOMPLETE_SEARCH);
    return queueFallback(job.id, album);
}

async function startSpotifySearch(
    job: DownloadJob,
    album: AlbumRetry,
): Promise<RetryResponse> {
    const { getSystemSettings } = await import("../../utils/systemSettings");
    const settings = await getSystemSettings();
    const musicPath = settings?.musicPath;
    const newJobId = job.id;
    if (!musicPath) {
        await failSoulseekRetry(newJobId, "Music path not configured");
        return { success: false, newJobId, error: "Music path not configured" };
    }
    const { soulseekService } = await import("../soulseek");
    const { artistName, albumTitle } = album;
    const tracks = [
        { artist: artistName, title: albumTitle, album: albumTitle },
    ];
    superviseRetry(
        newJobId,
        () =>
            soulseekService.searchAndDownloadBatch(
                tracks,
                musicPath,
                settings.soulseekConcurrentDownloads || 4,
            ),
        (result) => finishSpotifySearch(job, album, result),
        "Soulseek error",
    );
    return { success: true, newJobId };
}

async function retrySpotify(
    job: DownloadJob,
    userId: string,
    metadata: ReturnType<typeof retryMetadata>,
): Promise<RetryResult> {
    const { artistName, albumTitle } = metadata;
    if (
        typeof artistName !== "string" ||
        !artistName.trim() ||
        typeof albumTitle !== "string" ||
        !albumTitle.trim()
    ) {
        return {
            kind: "invalid",
            message: "Cannot retry: missing artist/album info",
        };
    }
    const retry = await createRetryJob(
        {
            userId,
            type: "album",
            targetMbid: job.targetMbid || `retry_${Date.now()}`,
            artistMbid: job.artistMbid,
            subject: `${artistName} - ${albumTitle}`,
            status: "processing",
            attempts: 1,
            startedAt: new Date(),
            metadata: {
                ...metadata,
                retryAttempt: true,
                currentSource: "soulseek",
            },
        },
        job.id,
    );
    try {
        return await startSpotifySearch(retry, {
            artistName,
            albumTitle,
            userId,
            metadata,
            mbid: job.targetMbid,
        });
    } catch (error) {
        await failSoulseekRetry(retry.id, "Soulseek error");
        throw error;
    }
}

async function retryArtist(
    jobId: string,
    userId: string,
    artistName: string,
    albumTitle: string,
    mbid: string,
): Promise<RetryResponse> {
    const { simpleDownloadManager } = await import("../simpleDownloadManager");
    const { success } = await simpleDownloadManager.startDownload(
        jobId,
        artistName,
        albumTitle,
        mbid,
        userId,
        false,
    );
    if (!success) log.warn("Artist retry failed", { jobId });
    return {
        success,
        newJobId: jobId,
        error: success ? null : "Download failed (details in server log)",
    };
}

function createLibraryRetry(
    job: DownloadJob,
    userId: string,
    metadata: ReturnType<typeof retryMetadata>,
) {
    const { subject, type, targetMbid, artistMbid } = job;
    const isAlbum = type === "album";
    return createRetryJob(
        {
            userId,
            type,
            targetMbid,
            artistMbid,
            subject,
            ...(isAlbum
                ? { status: "pending" }
                : { status: "processing", startedAt: new Date() }),
            metadata: {
                ...metadata,
                ...(isAlbum ? { queuedVia: ALBUM_DOWNLOAD_QUEUE_OWNER } : {}),
                statusText: "Queued",
            },
        },
        job.id,
    );
}

async function retryLibraryJob(
    job: DownloadJob,
    userId: string,
    metadata: ReturnType<typeof retryMetadata>,
): Promise<RetryResult> {
    const { subject, type, targetMbid, artistMbid } = job;
    if (!targetMbid)
        return { kind: "invalid", message: "Cannot retry: missing album MBID" };
    const parsed = parseArtistAlbumSubject(subject, { trim: false });
    const artistName = parsed.artist || subject;
    const albumTitle =
        (typeof metadata.albumTitle === "string" && metadata.albumTitle) ||
        parsed.album ||
        subject;
    const isAlbum = type === "album";
    const retry = await createLibraryRetry(job, userId, metadata);
    if (!isAlbum)
        return retryArtist(
            retry.id,
            userId,
            artistName,
            albumTitle,
            targetMbid,
        );
    enqueueAlbumDownloadInBackground({
        jobId: retry.id,
        type: "album",
        mbid: targetMbid,
        subject,
        artistName,
        albumTitle,
        artistMbid:
            artistMbid ??
            (typeof metadata.artistMbid === "string"
                ? metadata.artistMbid
                : undefined),
    });
    return { success: true, newJobId: retry.id, error: null };
}

async function retrySong(
    job: DownloadJob,
    userId: string,
): Promise<RetryResult> {
    const retry = await retrySongDownload(job, userId);
    return retry
        ? { success: true, newJobId: retry.jobId, error: null }
        : { kind: "invalid", message: "Cannot retry: unknown song" };
}

/** Retry an owned history row without carrying provider handles into the new job. */
export async function retryFailedDownload(
    id: string,
    userId: string,
): Promise<RetryResult> {
    const job = await prisma.downloadJob.findFirst({
        where: retryableJob(id, userId),
    });
    if (!job)
        return { kind: "missing", message: "Download not found or not failed" };
    const metadata = asPlainObject(job.metadata);
    if (metadata.downloadType === "pending-track-retry")
        return retryTrack({ userId, priorId: job.id, metadata });
    if (isSongDownloadQueueOwned(metadata)) return retrySong(job, userId);
    const identity = retryMetadata(metadata);
    if (metadata.downloadType === "spotify_import")
        return retrySpotify(job, userId, identity);
    return retryLibraryJob(job, userId, identity);
}
