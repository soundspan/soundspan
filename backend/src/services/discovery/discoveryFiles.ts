/**
 * Decides which files of a rejected discovery album may be deleted. Lidarr
 * manages the same folder as the library, so a file must be proven to come from
 * Discover Weekly. Everything else stays.
 */
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import {
    LidarrHttpError,
    type LidarrHttpClient,
} from "../lidarr/lidarrHttpClient";

const log = logger.child("DiscoveryFiles");

interface TrackFile {
    id: number;
    dateAdded?: string;
}

interface DiscoveryAlbumFilesQuery {
    id: string;
    catalogAlbumId?: string | null;
    lidarrAlbumId: number;
}

/** Start of the discovery download that found the Lidarr album without files. */
async function findDownloadStart({
    id,
    catalogAlbumId,
    lidarrAlbumId,
}: DiscoveryAlbumFilesQuery): Promise<Date | null> {
    // Listeners can share an album. Then only the first download found it empty.
    const owners = await prisma.discoveryAlbum.findMany({
        where: {
            OR: [{ id }, ...(catalogAlbumId ? [{ catalogAlbumId }] : [])],
        },
        select: { userId: true, weekStartDate: true },
    });
    if (owners.length === 0) return null;
    const job = await prisma.downloadJob.findFirst({
        where: {
            lidarrAlbumId,
            metadata: {
                path: ["emptyLidarrAlbumId"],
                equals: lidarrAlbumId,
            },
            discoveryBatch: {
                OR: owners.map(({ userId, weekStartDate }) => ({
                    userId,
                    weekStart: weekStartDate,
                })),
            },
        },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
    });
    return job?.createdAt ?? null;
}

async function wasRequestedForLibrary(lidarrAlbumId: number): Promise<boolean> {
    const job = await prisma.downloadJob.findFirst({
        where: { lidarrAlbumId, discoveryBatchId: null },
        select: { id: true },
    });
    return job !== null;
}

/**
 * List the files that Discover Weekly downloaded for an album. Returns null when
 * one file can belong to somebody else. A Lidarr failure throws.
 */
export async function findDiscoveryFiles(
    client: LidarrHttpClient,
    album: DiscoveryAlbumFilesQuery,
): Promise<number[] | null> {
    const { data: files } = await client.get<TrackFile[]>("/api/v1/trackFile", {
        params: { albumId: album.lidarrAlbumId },
    });
    if (files.length === 0) return [];
    const start = await findDownloadStart(album);
    if (!start || (await wasRequestedForLibrary(album.lidarrAlbumId)))
        return null;
    const allDownloaded = files.every(
        ({ dateAdded }) =>
            dateAdded !== undefined && Date.parse(dateAdded) >= start.getTime(),
    );
    return allDownloaded ? files.map((file) => file.id) : null;
}

/** Run a Lidarr delete that may find its target already gone. */
async function deleteIfPresent(
    client: LidarrHttpClient,
    path: string,
    params?: Record<string, unknown>,
): Promise<void> {
    try {
        await client.delete(path, { params });
    } catch (error) {
        if (error instanceof LidarrHttpError && error.status === 404) return;
        throw error;
    }
}

/**
 * Delete exactly the listed files, then the album entry in Lidarr. The entry
 * is removed without its folder, so files that appeared meanwhile stay.
 */
export async function removeDiscoveryFiles(
    client: LidarrHttpClient,
    lidarrAlbumId: number,
    fileIds: readonly number[],
): Promise<void> {
    try {
        // A monitored album without files would be downloaded again.
        await client.put("/api/v1/album/monitor", {
            albumIds: [lidarrAlbumId],
            monitored: false,
        });
        for (const id of fileIds)
            await deleteIfPresent(client, `/api/v1/trackFile/${id}`);
        await deleteIfPresent(client, `/api/v1/album/${lidarrAlbumId}`, {
            deleteFiles: false,
        });
    } catch (error) {
        log.warn("Lidarr kept a rejected discovery album", {
            lidarrAlbumId,
            error,
        });
    }
}
