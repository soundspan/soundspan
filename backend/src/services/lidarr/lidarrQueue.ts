import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { toErrorMessage } from "../../utils/errors";
import { getSystemSettings } from "../../utils/systemSettings";
import { isOwnTransfer } from "../download/lidarrWebhookJobs";
import {
    allSettledWithConcurrency,
    LidarrHttpClient,
    LidarrHttpError,
} from "./lidarrHttpClient";

interface QueueItem {
    id: number;
    albumId?: number;
    album?: { title?: string };
    title: string;
    status: string;
    downloadId: string;
    trackedDownloadStatus: string;
    trackedDownloadState: string;
    statusMessages: { title: string; messages: string[] }[];
    sizeleft?: number;
    size?: number;
}

/**
 * Whether a transfer failed. A healthy one is also `importPending` for a moment,
 * and a torrent without peers has the client status `warning` until one returns.
 */
function isFailedQueueItem(item: QueueItem): boolean {
    return (
        item.status === "failed" ||
        item.trackedDownloadStatus === "warning" ||
        item.trackedDownloadStatus === "error" ||
        item.trackedDownloadState === "importFailed"
    );
}

/** Keep the transfers that soundspan requested. Only those may be removed. */
async function selectOwnItems(items: QueueItem[]): Promise<QueueItem[]> {
    const own: QueueItem[] = [];
    for (const item of items) {
        if (await isOwnTransfer(prisma, item.downloadId)) own.push(item);
    }
    return own;
}

function queueItemTitle(item: QueueItem): string {
    return item.title || item.album?.title || "Unknown";
}

function summarizeQueueDeletions(
    items: QueueItem[],
    results: PromiseSettledResult<unknown>[],
): { removed: number; errors: string[] } {
    const errors: string[] = [];
    let removed = 0;
    for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        if (
            result.status === "fulfilled" ||
            (result.reason instanceof LidarrHttpError &&
                result.reason.status === 404)
        ) {
            removed += 1;
            logger.debug(`    Removed: ${queueItemTitle(items[index])}`);
        } else {
            errors.push(
                `Failed to remove ${items[index].id}: ${toErrorMessage(result.reason)}`,
            );
        }
    }
    return { removed, errors };
}

async function searchFailedAlbums(
    client: LidarrHttpClient,
    items: QueueItem[],
    signal?: AbortSignal,
): Promise<void> {
    const albumIds = items.flatMap((item) =>
        item.albumId === undefined ? [] : [item.albumId],
    );
    if (albumIds.length === 0) return;
    try {
        await client.post(
            "/api/v1/command",
            { name: "AlbumSearch", albumIds },
            { timeoutMs: 10_000, maxRetries: 0, signal },
        );
    } catch (error: unknown) {
        signal?.throwIfAborted();
        logger.debug(` Failed to trigger search: ${toErrorMessage(error)}`);
    }
}

interface QueueResponse {
    totalRecords: number;
    records: QueueItem[];
}

const QUEUE_PAGE_SIZE = 100;
const MAX_QUEUE_PAGES = 10;

/**
 * Read the queue before anything is removed from it. Entries of other requesters
 * stay in the queue, so the first page alone could hide those of soundspan.
 */
async function readQueue(
    client: LidarrHttpClient,
    config: { maxRetries?: number; signal?: AbortSignal } = {},
): Promise<QueueItem[]> {
    const items: QueueItem[] = [];
    for (let page = 1; page <= MAX_QUEUE_PAGES; page++) {
        const { data } = await client.get<QueueResponse>("/api/v1/queue", {
            params: {
                page,
                pageSize: QUEUE_PAGE_SIZE,
                includeUnknownArtistItems: true,
            },
            timeoutMs: 10_000,
            ...config,
        });
        const records = data.records ?? [];
        items.push(...records);
        if (records.length < QUEUE_PAGE_SIZE) break;
    }
    return items;
}

function createClient(lidarrUrl: string, apiKey: string): LidarrHttpClient {
    return new LidarrHttpClient(
        { baseUrl: lidarrUrl, apiKey },
        { timeoutMs: 30_000 },
    );
}

async function createSettingsClient(): Promise<LidarrHttpClient | null> {
    const settings = await getSystemSettings();
    if (
        !settings?.lidarrEnabled ||
        !settings.lidarrUrl ||
        !settings.lidarrApiKey
    ) {
        return null;
    }
    return createClient(settings.lidarrUrl, settings.lidarrApiKey);
}

/**
 * Removes and blocklists one queued download that soundspan requested, accepting
 * DELETE-only 404s.
 */
export async function blocklistQueueDownload(
    client: LidarrHttpClient,
    downloadId: string,
    skipRedownload: boolean,
): Promise<boolean> {
    let items: QueueItem[];
    try {
        items = await readQueue(client);
    } catch (error: unknown) {
        logger.error("[LIDARR] Failed to blocklist:", toErrorMessage(error));
        return false;
    }
    const item = items.find((record) => record.downloadId === downloadId);
    if (!item) {
        logger.debug(
            `[LIDARR] Download ${downloadId} not found in queue (may already be removed)`,
        );
        return true;
    }
    if (!(await isOwnTransfer(prisma, downloadId))) {
        logger.debug(`[LIDARR] Kept a download of another requester`);
        return false;
    }
    try {
        logger.debug(`[LIDARR] Blocklisting and removing: ${item.title}`);
        await client.delete(`/api/v1/queue/${item.id}`, {
            params: { removeFromClient: true, blocklist: true, skipRedownload },
            timeoutMs: 10_000,
        });
        logger.debug(`[LIDARR] Successfully blocklisted: ${item.title}`);
        return true;
    } catch (error: unknown) {
        if (error instanceof LidarrHttpError && error.status === 404)
            return true;
        logger.error("[LIDARR] Failed to blocklist:", toErrorMessage(error));
        return false;
    }
}

/**
 * Clears failed queue entries that soundspan requested and asks Lidarr to search
 * their albums again.
 */
export async function clearFailedQueue(
    client: LidarrHttpClient,
    signal?: AbortSignal,
): Promise<{ removed: number; errors: string[] }> {
    try {
        const items = await readQueue(client, { maxRetries: 0, signal });
        const failedItems = await selectOwnItems(
            items.filter(isFailedQueueItem),
        );
        const results = await allSettledWithConcurrency(
            failedItems,
            2,
            (item) =>
                client.delete(`/api/v1/queue/${item.id}`, {
                    params: {
                        removeFromClient: true,
                        blocklist: true,
                        skipRedownload: false,
                    },
                    timeoutMs: 10_000,
                    maxRetries: 0,
                    signal,
                }),
        );
        signal?.throwIfAborted();
        const summary = summarizeQueueDeletions(failedItems, results);
        await searchFailedAlbums(client, failedItems, signal);
        return summary;
    } catch (error: unknown) {
        const message = toErrorMessage(error);
        logger.error("   Queue cleanup failed:", message);
        return { removed: 0, errors: [message] };
    }
}

/** Returns the current Lidarr queue count. */
export async function getQueueCount(
    lidarrUrl: string,
    apiKey: string,
): Promise<number> {
    const client = createClient(lidarrUrl, apiKey);
    try {
        const response = await client.get<QueueResponse>("/api/v1/queue", {
            params: { page: 1, pageSize: 1 },
        });
        return response.data.totalRecords;
    } catch (error: unknown) {
        logger.error("Failed to get queue count:", toErrorMessage(error));
        return 0;
    }
}

/** Returns all items in the configured Lidarr queue. */
export async function getQueue(): Promise<QueueItem[]> {
    const client = await createSettingsClient();
    if (!client) return [];
    try {
        const response = await client.get<QueueResponse>("/api/v1/queue", {
            params: {
                page: 1,
                pageSize: 100,
                includeUnknownArtistItems: true,
            },
        });
        return response.data.records ?? [];
    } catch (error: unknown) {
        logger.error("Failed to get Lidarr queue:", toErrorMessage(error));
        return [];
    }
}

/** Reports whether a configured Lidarr download remains active. */
export async function isDownloadActive(
    downloadId: string,
): Promise<{ active: boolean; status?: string; progress?: number }> {
    const client = await createSettingsClient();
    if (!client) return { active: false };
    try {
        const response = await client.get<QueueResponse>("/api/v1/queue", {
            params: {
                page: 1,
                pageSize: 100,
                includeUnknownArtistItems: true,
            },
        });
        const item = response.data.records.find(
            (record) => record.downloadId === downloadId,
        );
        if (!item) return { active: false, status: "not_found" };
        const active =
            item.status === "downloading" ||
            (item.trackedDownloadState === "downloading" &&
                item.trackedDownloadStatus !== "warning");
        return {
            active,
            status: item.trackedDownloadState || item.status,
            progress:
                item.sizeleft && item.size
                    ? Math.round((1 - item.sizeleft / item.size) * 100)
                    : undefined,
        };
    } catch (error: unknown) {
        logger.error("Failed to check download status:", toErrorMessage(error));
        return { active: false };
    }
}
