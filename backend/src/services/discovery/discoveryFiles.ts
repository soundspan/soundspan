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
    rgMbid: string;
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
            status: "completed",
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

/** Whether somebody liked the album or requested it for the library. */
async function isWanted({
    rgMbid,
    lidarrAlbumId,
}: DiscoveryAlbumFilesQuery): Promise<boolean> {
    const claims = await Promise.all([
        prisma.downloadJob.findFirst({
            where: {
                discoveryBatchId: null,
                // A new request has no Lidarr album yet.
                OR: [{ lidarrAlbumId }, { targetMbid: rgMbid }],
            },
            select: { id: true },
        }),
        prisma.musicRequest.findFirst({
            where: { rgMbid, status: { notIn: ["denied", "cancelled"] } },
            select: { id: true },
        }),
        prisma.discoveryAlbum.findFirst({
            where: { lidarrAlbumId, status: { in: ["LIKED", "MOVED"] } },
            select: { id: true },
        }),
    ]);
    return claims.some((claim) => claim !== null);
}

/**
 * List the files that Discover Weekly downloaded for an album. Returns null when
 * one file can belong to somebody else. A Lidarr failure throws.
 */
export async function findDiscoveryFiles(
    client: LidarrHttpClient,
    album: DiscoveryAlbumFilesQuery,
): Promise<number[] | null> {
    if (await isWanted(album)) return null;
    const { data: files } = await client.get<TrackFile[]>("/api/v1/trackFile", {
        params: { albumId: album.lidarrAlbumId },
    });
    if (files.length === 0) return [];
    const start = await findDownloadStart(album);
    if (!start) return null;
    const allDownloaded = files.every(
        ({ dateAdded }) =>
            dateAdded !== undefined && Date.parse(dateAdded) > start.getTime(),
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
 * is removed without its folder, so files that appeared meanwhile stay. Returns
 * whether Lidarr did all of it.
 */
export async function removeDiscoveryFiles(
    client: LidarrHttpClient,
    lidarrAlbumId: number,
    fileIds: readonly number[],
): Promise<boolean> {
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
        return true;
    } catch (error) {
        log.warn("Lidarr kept a rejected discovery album", {
            lidarrAlbumId,
            error,
        });
        return false;
    }
}
