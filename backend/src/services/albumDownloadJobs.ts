import type { Prisma } from "@prisma/client";
import { getArtistCorrection } from "./musicData/artistNames";
import { logger } from "../utils/logger";
import { ALBUM_DOWNLOAD_QUEUE_OWNER } from "./albumDownloadQueueOwnership";
import {
    type ActiveDownloadJobDatabase,
    type ActiveDownloadJobResult,
    createOrReuseActiveJob,
} from "./download/activeDownloadJob";

const log = logger.child?.("AlbumDownloadJobs") ?? logger;

/** Input shared by every album download-job creator. */
export interface CreateAlbumDownloadJobParams {
    userId: string;
    mbid: string;
    subject: string;
    artistName?: string;
    artistMbid?: string;
    albumTitle?: string;
    downloadType: "library" | "discovery";
    rootFolderPath: string;
    metadata: Readonly<{
        queuedVia: typeof ALBUM_DOWNLOAD_QUEUE_OWNER;
        noFallback?: boolean;
    }>;
}

/** A newly created job or the active job that already owns the album. */
export interface AlbumDownloadJobResult extends ActiveDownloadJobResult {
    verifiedArtistName?: string;
}

/** Resolve the canonical artist name used in album download metadata. */
export async function resolveAlbumDownloadArtistName(
    artistName?: string,
): Promise<string | undefined> {
    if (!artistName) return artistName;
    try {
        const correction = await getArtistCorrection(artistName);
        if (correction?.corrected) return correction.canonicalName;
    } catch (error) {
        log.warn(`LastFM correction lookup failed for "${artistName}":`, error);
    }
    return artistName;
}

function albumJobData(
    params: CreateAlbumDownloadJobParams,
    verifiedArtistName?: string,
): Prisma.DownloadJobUncheckedCreateInput {
    return {
        userId: params.userId,
        subject: params.subject,
        type: "album",
        targetMbid: params.mbid,
        status: "pending",
        metadata: {
            ...params.metadata,
            downloadType: params.downloadType,
            rootFolderPath: params.rootFolderPath,
            artistName: verifiedArtistName,
            artistMbid: params.artistMbid,
            albumTitle: params.albumTitle,
            statusText: "Queued",
        },
    };
}

/** Create or reuse the active album download job under the existing lock fence. */
export async function createAlbumDownloadJob(
    params: CreateAlbumDownloadJobParams,
    database?: ActiveDownloadJobDatabase,
    verifiedArtistNameOverride?: string,
): Promise<AlbumDownloadJobResult> {
    const verifiedArtistName =
        verifiedArtistNameOverride ??
        (await resolveAlbumDownloadArtistName(params.artistName));
    const result = await createOrReuseActiveJob(
        albumJobData(params, verifiedArtistName),
        database,
    );
    return { ...result, verifiedArtistName };
}
