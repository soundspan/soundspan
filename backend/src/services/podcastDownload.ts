import { prisma } from "../utils/db";
import { withPrismaRetry } from "../utils/prismaRetry";
import { logger } from "../utils/logger";
import { config } from "../config";
import fs from "fs/promises";
import { createWriteStream } from "fs";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { closeStream } from "./remoteProviders/response";
import path from "path";
import type { AxiosResponse } from "axios";
import pLimit from "p-limit";
import {
    episodeLength,
    openEpisodeDownload,
    PodcastMediaBlockedError,
} from "./podcastMedia";
import { safeResolvePath } from "../utils/safeResolvePath";
import {
    DownloadSaveAborted,
    saveEpisodeDownload,
    subscribedEpisode,
} from "./podcastListenerState";

/**
 * PodcastDownloadService - Background download and caching of podcast episodes
 *
 * Features:
 * - Non-blocking background downloads when episodes are played
 * - 30-day cache expiry with automatic cleanup
 * - Proper range request support for cached files
 */

// Track in-progress downloads to avoid duplicates
const downloadingEpisodes = new Set<string>();

// Track download progress (episodeId -> { bytesDownloaded, totalBytes })
interface DownloadProgress {
    bytesDownloaded: number;
    totalBytes: number;
}
const downloadProgress = new Map<string, DownloadProgress>();
const PODCAST_DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;
const MAX_PODCAST_EPISODE_ID_LENGTH = 128;
const PODCAST_EPISODE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const PODCAST_AUTO_CACHE_CONCURRENCY = 3;
const PODCAST_AUTO_CACHE_QUEUE_CAPACITY = 32;
/** Maximum declared or observed bytes accepted for one podcast download. */
export const MAX_PODCAST_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const podcastDownloadLogger = logger.child("PodcastDownload");
const autoCacheDownloadLimit = pLimit(PODCAST_AUTO_CACHE_CONCURRENCY);
const admittedAutoCacheDownloads = new Set<Promise<void>>();

class PodcastDownloadIdleError extends Error {
    constructor() {
        super("Podcast download stalled");
        this.name = "PodcastDownloadIdleError";
    }
}

class PodcastDownloadLimitError extends Error {
    constructor() {
        super("Podcast enclosure exceeds maximum download size");
        this.name = "PodcastDownloadLimitError";
    }
}

class PodcastDownloadMetadataError extends Error {}

class PodcastDownloadAuthorizationError extends Error {
    constructor() {
        super("Podcast episode is not available to this user");
        this.name = "PodcastDownloadAuthorizationError";
    }
}

// Cache directory for podcast audio files
const getPodcastCacheDir = (): string => {
    return path.resolve(config.music.transcodeCachePath, "../podcast-audio");
};

function isValidEpisodeId(episodeId: string): boolean {
    return (
        episodeId.length > 0 &&
        episodeId.length <= MAX_PODCAST_EPISODE_ID_LENGTH &&
        PODCAST_EPISODE_ID_PATTERN.test(episodeId)
    );
}

function resolvePodcastCacheFile(
    episodeId: string,
    extension: "mp3" | "tmp",
): string | null {
    if (!isValidEpisodeId(episodeId)) return null;
    return safeResolvePath(getPodcastCacheDir(), `${episodeId}.${extension}`);
}

function resolveStoredPodcastCacheFile(localPath: string): string | null {
    const cacheDir = getPodcastCacheDir();
    const resolvedLocalPath = path.resolve(localPath);
    if (path.extname(resolvedLocalPath).toLowerCase() !== ".mp3") return null;
    const relativePath = path.relative(cacheDir, resolvedLocalPath);
    return safeResolvePath(cacheDir, relativePath);
}

interface AuthorizedCacheMetadata {
    episode: { fileSize: number | null; podcastId: string };
    download: { userId: string; fileSizeMb: number };
}

async function findAuthorizedCacheMetadata(
    episodeId: string,
): Promise<AuthorizedCacheMetadata | null> {
    const episode = await withPrismaRetry(
        "getCachedFilePath.podcastEpisode.findUnique",
        () =>
            prisma.podcastEpisode.findUnique({
                where: { id: episodeId },
                select: { fileSize: true, podcastId: true },
            }),
    );
    if (!episode) return null;

    const download = await withPrismaRetry(
        "getCachedFilePath.podcastDownload.findFirst",
        () =>
            prisma.podcastDownload.findFirst({
                where: { episodeId },
                select: { userId: true, fileSizeMb: true },
            }),
    );
    if (!download) return null;

    const subscription = await withPrismaRetry(
        "getCachedFilePath.podcastSubscription.findUnique",
        () =>
            prisma.podcastSubscription.findUnique({
                where: {
                    userId_podcastId: {
                        userId: download.userId,
                        podcastId: episode.podcastId,
                    },
                },
                select: { userId: true },
            }),
    );
    return subscription ? { episode, download } : null;
}

async function deleteInvalidCachedFile(
    episodeId: string,
    cachedPath: string,
    reason: string,
): Promise<void> {
    podcastDownloadLogger.debug("Discarding invalid episode cache", { reason });
    await fs.unlink(cachedPath).catch(() => {});
    await withPrismaRetry(
        "getCachedFilePath.podcastDownload.deleteMany.invalidSize",
        () => prisma.podcastDownload.deleteMany({ where: { episodeId } }),
    );
}

async function hasValidCachedFileSize(
    episodeId: string,
    cachedPath: string,
    actualBytes: number,
    metadata: AuthorizedCacheMetadata,
): Promise<boolean> {
    const canonicalBytes = metadata.episode.fileSize || 0;
    if (
        canonicalBytes > 0 &&
        Math.abs(actualBytes - canonicalBytes) / canonicalBytes > 0.01
    ) {
        await deleteInvalidCachedFile(
            episodeId,
            cachedPath,
            `Canonical size mismatch (${actualBytes}/${canonicalBytes})`,
        );
        return false;
    }

    const recordedBytes = metadata.download.fileSizeMb * 1024 * 1024;
    if (
        recordedBytes > 0 &&
        Math.abs(actualBytes - recordedBytes) / recordedBytes > 0.01
    ) {
        await deleteInvalidCachedFile(
            episodeId,
            cachedPath,
            `Recorded size mismatch (${actualBytes}/${Math.round(recordedBytes)})`,
        );
        return false;
    }
    return true;
}

/**
 * Get download progress for an episode
 * Returns { progress: 0-100, downloading: boolean } or null if not downloading
 */
export function getDownloadProgress(
    episodeId: string,
): { progress: number; downloading: boolean } | null {
    if (!downloadingEpisodes.has(episodeId)) {
        return null;
    }

    const progress = downloadProgress.get(episodeId);
    if (!progress || progress.totalBytes === 0) {
        return { progress: 0, downloading: true };
    }

    const percent = Math.round(
        (progress.bytesDownloaded / progress.totalBytes) * 100,
    );
    return { progress: Math.min(100, percent), downloading: true };
}

/**
 * Check if a cached file exists and is valid
 * Returns null if file doesn't exist, is empty, or is still being downloaded
 */
export async function getCachedFilePath(
    episodeId: string,
): Promise<string | null> {
    const cachedPath = resolvePodcastCacheFile(episodeId, "mp3");
    if (!cachedPath) return null;

    // Don't return cache path if still downloading - file may be incomplete
    if (downloadingEpisodes.has(episodeId)) {
        podcastDownloadLogger.debug(
            "Skipping the cache during an episode download",
        );
        return null;
    }

    return readCachedFile(episodeId, cachedPath);
}

async function readCachedFile(episodeId: string, cachedPath: string) {
    try {
        const metadata = await findAuthorizedCacheMetadata(episodeId);
        if (!metadata) return null;

        await fs.access(cachedPath, fs.constants.F_OK);
        const stats = await fs.stat(cachedPath);

        if (stats.size <= 0) return null;
        if (
            !(await hasValidCachedFileSize(
                episodeId,
                cachedPath,
                stats.size,
                metadata,
            ))
        ) {
            return null;
        }

        await withPrismaRetry(
            "getCachedFilePath.podcastDownload.updateMany.lastAccessedAt",
            () =>
                prisma.podcastDownload.updateMany({
                    where: { episodeId },
                    data: { lastAccessedAt: new Date() },
                }),
        );
        podcastDownloadLogger.debug("Validated cached episode", {
            bytes: stats.size,
        });
        return cachedPath;
    } catch {
        return null;
    }
}

async function performAutoCacheDownload(
    episodeId: string,
    audioUrl: string,
    userId: string,
): Promise<void> {
    try {
        await performDownload(episodeId, audioUrl, userId);
    } catch (error) {
        podcastDownloadLogger.error("Background download failed", {
            reason: classifyDownloadFailure(error).reason,
        });
    } finally {
        downloadingEpisodes.delete(episodeId);
    }
}

function enqueueAutoCacheDownload(
    episodeId: string,
    audioUrl: string,
    userId: string,
): boolean {
    downloadingEpisodes.add(episodeId);
    const task = autoCacheDownloadLimit(() =>
        performAutoCacheDownload(episodeId, audioUrl, userId),
    );
    admittedAutoCacheDownloads.add(task);
    void task.then(
        () => admittedAutoCacheDownloads.delete(task),
        () => {
            admittedAutoCacheDownloads.delete(task);
            downloadingEpisodes.delete(episodeId);
            podcastDownloadLogger.error("Auto-cache queue failed");
        },
    );
    return true;
}

function rejectAutoCacheQueueOverflow(): false {
    podcastDownloadLogger.warn("Podcast auto-cache queue at capacity", {
        active: autoCacheDownloadLimit.activeCount,
        capacity: PODCAST_AUTO_CACHE_QUEUE_CAPACITY,
        queued: autoCacheDownloadLimit.pendingCount,
    });
    return false;
}

/**
 * Start a bounded background auto-cache download for an episode.
 * Returns whether the work was admitted; duplicate, invalid, and overflow work
 * is rejected without starting another download.
 */
export function downloadInBackground(
    episodeId: string,
    audioUrl: string,
    userId: string,
): boolean {
    if (!resolvePodcastCacheFile(episodeId, "mp3")) {
        podcastDownloadLogger.warn("Rejected invalid podcast episode ID");
        return false;
    }
    if (downloadingEpisodes.has(episodeId)) {
        podcastDownloadLogger.debug("Skipping duplicate episode download");
        return false;
    }
    if (
        autoCacheDownloadLimit.pendingCount >= PODCAST_AUTO_CACHE_QUEUE_CAPACITY
    ) {
        return rejectAutoCacheQueueOverflow();
    }
    return enqueueAutoCacheDownload(episodeId, audioUrl, userId);
}

/** Return the process-wide podcast auto-cache queue state. */
export function getAutoCacheDownloadQueueState(): {
    active: number;
    capacity: number;
    concurrency: number;
    queued: number;
} {
    return {
        active: autoCacheDownloadLimit.activeCount,
        capacity: PODCAST_AUTO_CACHE_QUEUE_CAPACITY,
        concurrency: PODCAST_AUTO_CACHE_CONCURRENCY,
        queued: autoCacheDownloadLimit.pendingCount,
    };
}

/** Wait until all podcast auto-cache downloads admitted so far have settled. */
export async function drainAutoCacheDownloadQueue(): Promise<void> {
    await Promise.allSettled([...admittedAutoCacheDownloads]);
}

interface PodcastDownloadPaths {
    cacheDir: string;
    tempPath: string;
    finalPath: string;
}

function getPodcastDownloadPaths(episodeId: string): PodcastDownloadPaths {
    const tempPath = resolvePodcastCacheFile(episodeId, "tmp");
    const finalPath = resolvePodcastCacheFile(episodeId, "mp3");
    if (!tempPath || !finalPath) throw new PodcastDownloadAuthorizationError();
    return { cacheDir: getPodcastCacheDir(), tempPath, finalPath };
}

async function authorizePodcastDownload(episodeId: string, userId: string) {
    const episode = await withPrismaRetry(
        "performDownload.podcastEpisode.findUnique.authorization",
        () =>
            prisma.podcastEpisode.findUnique({
                where: { id: episodeId },
                select: { fileSize: true, podcastId: true },
            }),
    );
    if (!episode?.podcastId) throw new PodcastDownloadAuthorizationError();

    const subscription = await withPrismaRetry(
        "performDownload.podcastSubscription.findUnique.authorization",
        () =>
            prisma.podcastSubscription.findUnique({
                where: {
                    userId_podcastId: { userId, podcastId: episode.podcastId },
                },
                select: { userId: true },
            }),
    );
    if (!subscription) throw new PodcastDownloadAuthorizationError();
    const access = subscribedEpisode(userId, {
        episodeId,
        podcastId: episode.podcastId,
    });
    if (!access) throw new PodcastDownloadAuthorizationError();
    return { fileSize: episode.fileSize, access };
}

function getDeclaredDownloadBytes(response: AxiosResponse<Readable>): number {
    const rawDeclared = response.headers["content-length"];
    if (
        rawDeclared === undefined ||
        rawDeclared === 0 ||
        (typeof rawDeclared === "string" && /^0+$/.test(rawDeclared))
    )
        return 0;
    return episodeLength(rawDeclared) ?? MAX_PODCAST_DOWNLOAD_BYTES + 1;
}

async function determineExpectedDownloadBytes(
    episodeId: string,
    storedBytes: number | null,
    response: AxiosResponse<Readable>,
): Promise<number> {
    const declaredBytes = getDeclaredDownloadBytes(response);
    const expectedBytes = declaredBytes || storedBytes || 0;
    if (expectedBytes > MAX_PODCAST_DOWNLOAD_BYTES)
        throw new PodcastDownloadLimitError();
    if (declaredBytes === 0) return expectedBytes;

    try {
        if (
            !storedBytes ||
            Math.abs(storedBytes - declaredBytes) / storedBytes > 0.01
        ) {
            await withPrismaRetry(
                "performDownload.podcastEpisode.update.fileSize",
                () =>
                    prisma.podcastEpisode.update({
                        where: { id: episodeId },
                        data: { fileSize: declaredBytes },
                    }),
            );
        }
    } catch {
        podcastDownloadLogger.warn(
            "Failed to persist the podcast download size",
        );
    }
    return expectedBytes;
}

interface DownloadStreamState {
    bytesDownloaded: number;
    idleTimer?: ReturnType<typeof setTimeout>;
    lastLogTime: number;
}

function recordDownloadedChunk(
    state: DownloadStreamState,
    episodeId: string,
    expectedBytes: number,
    chunkLength: number,
): boolean {
    state.bytesDownloaded += chunkLength;
    if (state.bytesDownloaded > MAX_PODCAST_DOWNLOAD_BYTES) return false;
    downloadProgress.set(episodeId, {
        bytesDownloaded: state.bytesDownloaded,
        totalBytes: expectedBytes,
    });
    const now = Date.now();
    if (now - state.lastLogTime <= 30000) return true;
    const percent = expectedBytes
        ? Math.round((state.bytesDownloaded / expectedBytes) * 100)
        : 0;
    podcastDownloadLogger.debug("Episode download progress", {
        percent,
        bytes: state.bytesDownloaded,
    });
    state.lastLogTime = now;
    return true;
}

function downloadMeter(
    episodeId: string,
    expectedBytes: number,
    state: DownloadStreamState,
    controller: AbortController,
): Transform {
    return new Transform({
        transform(chunk: Buffer, _encoding, done) {
            const accepted = recordDownloadedChunk(
                state,
                episodeId,
                expectedBytes,
                chunk.length,
            );
            if (!accepted) {
                controller.abort(new PodcastDownloadLimitError());
                return done();
            }
            state.idleTimer?.refresh();
            done(null, chunk);
        },
    });
}

async function streamDownloadToFile(
    episodeId: string,
    tempPath: string,
    expectedBytes: number,
    body: Readable,
    controller: AbortController,
): Promise<void> {
    const state: DownloadStreamState = {
        bytesDownloaded: 0,
        lastLogTime: Date.now(),
    };
    podcastDownloadLogger.debug("Downloading episode", { expectedBytes });
    downloadProgress.set(episodeId, {
        bytesDownloaded: 0,
        totalBytes: expectedBytes,
    });
    const meter = downloadMeter(episodeId, expectedBytes, state, controller);
    state.idleTimer = setTimeout(
        () => controller.abort(new PodcastDownloadIdleError()),
        PODCAST_DOWNLOAD_IDLE_TIMEOUT_MS,
    );
    state.idleTimer.unref();
    try {
        await pipeline(body, meter, createWriteStream(tempPath), {
            signal: controller.signal,
        });
    } catch (error) {
        controller.signal.throwIfAborted();
        throw error;
    } finally {
        clearTimeout(state.idleTimer);
    }
}

async function receiveEpisode(
    episodeId: string,
    audioUrl: string,
    tempPath: string,
    storedBytes: number | null,
): Promise<number> {
    const controller = new AbortController();
    const response = await openEpisodeDownload(audioUrl, controller.signal);
    // The response can fail while the size update is still awaiting PostgreSQL.
    const fail = (error: Error) => controller.abort(error);
    const aborted = () => fail(new Error("Download aborted by server"));
    const body = response.data;
    body.on("error", fail);
    body.once("aborted", aborted);
    try {
        const expectedBytes = await determineExpectedDownloadBytes(
            episodeId,
            storedBytes,
            response,
        );
        controller.signal.throwIfAborted();
        await streamDownloadToFile(
            episodeId,
            tempPath,
            expectedBytes,
            body,
            controller,
        );
        return expectedBytes;
    } catch (error) {
        closeStream(response);
        controller.abort();
        throw error;
    } finally {
        body.off("error", fail);
        body.off("aborted", aborted);
    }
}

async function removeUnreferencedEpisode(episodeId: string, path: string) {
    try {
        const references = await prisma.podcastDownload.count({
            where: { episodeId },
        });
        if (references === 0) await fs.unlink(path);
    } catch {
        podcastDownloadLogger.warn("Could not remove unpublished episode");
    }
}

async function finalizePodcastDownload(
    access: Parameters<typeof saveEpisodeDownload>[0],
    paths: PodcastDownloadPaths,
    expectedBytes: number,
): Promise<void> {
    const stats = await fs.stat(paths.tempPath);
    if (stats.size === 0) throw new Error("Downloaded file is empty");
    if (expectedBytes > 0) {
        const variance = Math.abs(stats.size - expectedBytes) / expectedBytes;
        if (variance > 0.01) {
            throw new Error(
                `Download incomplete: got ${stats.size} bytes, expected ${expectedBytes}`,
            );
        }
    }

    await fs.rename(paths.tempPath, paths.finalPath);
    const saved = await saveEpisodeDownload(access, {
        localPath: paths.finalPath,
        fileSizeMb: stats.size / 1024 / 1024,
    }).catch((error: unknown) => {
        if (error instanceof DownloadSaveAborted) return null;
        // A lost commit acknowledgement may leave a row pointing to this file.
        throw new PodcastDownloadMetadataError();
    });
    if (!saved) {
        await removeUnreferencedEpisode(access.where.id, paths.finalPath);
        if (saved === null) throw new PodcastDownloadMetadataError();
        throw new PodcastDownloadAuthorizationError();
    }
    podcastDownloadLogger.debug("Cached episode", { bytes: stats.size });
}

async function performDownloadAttempt(
    episodeId: string,
    audioUrl: string,
    userId: string,
    paths: PodcastDownloadPaths,
): Promise<void> {
    const episode = await authorizePodcastDownload(episodeId, userId);
    if (
        episode.fileSize !== null &&
        episode.fileSize > MAX_PODCAST_DOWNLOAD_BYTES
    ) {
        throw new PodcastDownloadLimitError();
    }
    await fs.mkdir(paths.cacheDir, { recursive: true });

    if (await readCachedFile(episodeId, paths.finalPath)) return;
    await fs.unlink(paths.tempPath).catch(() => {});

    const expectedBytes = await receiveEpisode(
        episodeId,
        audioUrl,
        paths.tempPath,
        episode.fileSize,
    );
    await finalizePodcastDownload(episode.access, paths, expectedBytes);
}

function classifyDownloadFailure(error: unknown) {
    if (error instanceof PodcastDownloadMetadataError)
        return { reason: "metadata", retry: false };
    if (error instanceof PodcastMediaBlockedError)
        return { reason: "blocked", retry: false };
    if (error instanceof PodcastDownloadLimitError)
        return { reason: "size", retry: false };
    if (error instanceof PodcastDownloadAuthorizationError)
        return { reason: "authorization", retry: false };
    if (error instanceof PodcastDownloadIdleError)
        return { reason: "idle-timeout", retry: true };
    return { reason: "transfer", retry: true };
}

async function performDownload(
    episodeId: string,
    audioUrl: string,
    userId: string,
): Promise<void> {
    const maxAttempts = 3;
    const delayMs = 5_000;
    const paths = getPodcastDownloadPaths(episodeId);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        podcastDownloadLogger.debug("Starting episode download", {
            attempt,
            maxAttempts,
        });
        try {
            await performDownloadAttempt(episodeId, audioUrl, userId, paths);
            downloadProgress.delete(episodeId);
            return;
        } catch (error) {
            await fs.unlink(paths.tempPath).catch(() => {});
            downloadProgress.delete(episodeId);
            const failure = classifyDownloadFailure(error);
            if (!failure.retry || attempt === maxAttempts) {
                throw error;
            }
            podcastDownloadLogger.debug("Retrying episode download", {
                attempt,
                delayMs,
                reason: failure.reason,
            });
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
}

interface ExpiredPodcastDownload {
    id: string;
    localPath: string;
    fileSizeMb: number;
}

async function deleteExpiredPodcastDownload(
    download: ExpiredPodcastDownload,
): Promise<number | null> {
    try {
        const safeLocalPath = resolveStoredPodcastCacheFile(download.localPath);
        if (safeLocalPath) {
            await fs.unlink(safeLocalPath).catch(() => {});
        } else {
            podcastDownloadLogger.warn(
                "Skipped unsafe podcast cache cleanup path",
            );
        }
        await withPrismaRetry(
            "cleanupExpiredCache.podcastDownload.delete",
            () =>
                prisma.podcastDownload.delete({
                    where: { id: download.id },
                }),
        );
        podcastDownloadLogger.debug("Deleted expired episode cache record");
        return safeLocalPath ? download.fileSizeMb : 0;
    } catch {
        podcastDownloadLogger.error(
            "Failed to delete an expired podcast download",
        );
        return null;
    }
}

/**
 * Clean up cached episodes older than 30 days
 * Should be called periodically (e.g., daily)
 */
export async function cleanupExpiredCache(): Promise<{
    deleted: number;
    freedMb: number;
}> {
    podcastDownloadLogger.debug("Starting cache cleanup");

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // Find expired downloads
    const expiredDownloads = await withPrismaRetry(
        "cleanupExpiredCache.podcastDownload.findMany",
        () =>
            prisma.podcastDownload.findMany({
                where: {
                    lastAccessedAt: { lt: thirtyDaysAgo },
                },
            }),
    );

    let deleted = 0;
    let freedMb = 0;

    for (const download of expiredDownloads) {
        const freedForDownload = await deleteExpiredPodcastDownload(download);
        if (freedForDownload === null) continue;
        deleted++;
        freedMb += freedForDownload;
    }

    podcastDownloadLogger.debug(
        `Cleanup complete: ${deleted} records deleted, ${freedMb.toFixed(1)}MB freed`,
    );

    return { deleted, freedMb };
}

/**
 * Get cache statistics
 */
export async function getCacheStats(): Promise<{
    totalFiles: number;
    totalSizeMb: number;
    oldestFile: Date | null;
}> {
    const downloads = await withPrismaRetry(
        "getCacheStats.podcastDownload.findMany",
        () =>
            prisma.podcastDownload.findMany({
                select: {
                    fileSizeMb: true,
                    downloadedAt: true,
                },
                orderBy: { downloadedAt: "asc" },
            }),
    );

    return {
        totalFiles: downloads.length,
        totalSizeMb: downloads.reduce((sum, d) => sum + d.fileSizeMb, 0),
        oldestFile: downloads.length > 0 ? downloads[0].downloadedAt : null,
    };
}

/**
 * Check if an episode is currently being downloaded
 */
export function isDownloading(episodeId: string): boolean {
    return downloadingEpisodes.has(episodeId);
}
