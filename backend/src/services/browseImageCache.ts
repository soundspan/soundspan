import crypto from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { config } from "../config";
import { logger } from "../utils/logger";
import { coalesceInFlightByKey } from "../utils/singleflight";
import { fetchExternalImage } from "./imageProxy";
import {
    BrowseImageCacheQuota,
    browseImageCachePaths,
    isMissingFileError,
    removeFileIfPresent,
} from "./browseImageCacheQuota";
import { recordBrowseImageCacheResult } from "../metrics";

const MIN_IMAGE_BYTES = 500;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB — YouTube thumbnails are typically 20-100 KB
const QUERYLESS_THUMBNAIL_HOST_SUFFIXES = [
    ".googleusercontent.com",
    ".ggpht.com",
    ".ytimg.com",
];
const QUERYLESS_THUMBNAIL_HOSTS = new Set(["resources.tidal.com"]);
const browseImageCacheLogger = logger.child("BrowseImageCache");
const inFlightFetches = new Map<
    string,
    Promise<BrowseImageCacheEntry | null>
>();
let cacheQuotaPromise: Promise<BrowseImageCacheQuota> | null = null;

/**
 * Returns the canonical root used for server-managed browse images.
 */
export function getBrowseImageCacheRoot(): string {
    return path.resolve(config.music.transcodeCachePath, "../covers/browse");
}

/**
 * Creates the cache directory and its quota tracker lazily on first call. The
 * first sync starts here, so it is usually done when the first write needs it.
 */
function openCache(): Promise<BrowseImageCacheQuota> {
    cacheQuotaPromise ??= createCache(getBrowseImageCacheRoot());
    return cacheQuotaPromise;
}

async function createCache(cacheDir: string): Promise<BrowseImageCacheQuota> {
    await fs.mkdir(cacheDir, { recursive: true });
    const quota = new BrowseImageCacheQuota(
        cacheDir,
        () => config.browseImageCache,
    );
    quota.startFirstSync();
    return quota;
}

function isQuerylessThumbnailHost(hostname: string): boolean {
    const normalized = hostname.toLowerCase();
    return (
        QUERYLESS_THUMBNAIL_HOSTS.has(normalized) ||
        QUERYLESS_THUMBNAIL_HOST_SUFFIXES.some(
            (suffix) =>
                normalized === suffix.slice(1) || normalized.endsWith(suffix),
        )
    );
}

/**
 * Canonicalizes provider thumbnail URLs without collapsing path-based image transforms.
 */
export function canonicalizeBrowseImageUrl(url: string): string {
    try {
        const parsed = new URL(url);
        parsed.hash = "";
        if (isQuerylessThumbnailHost(parsed.hostname)) parsed.search = "";
        return parsed.toString();
    } catch {
        return url;
    }
}

/**
 * Produces a deterministic cache key (SHA-256 hex) for a given URL.
 */
export function browseImageCacheKey(url: string): string {
    return crypto
        .createHash("sha256")
        .update(canonicalizeBrowseImageUrl(url))
        .digest("hex");
}

/**
 * Cached image metadata stored alongside the file.
 */
export interface BrowseImageCacheEntry {
    filePath: string;
    contentType: string;
}

/**
 * Returns the cached image entry if the file exists on disk, or null.
 * Lookups never wait for writes or evictions of other images. The file can
 * still be evicted before the caller opens it.
 */
export async function getBrowseImageFromCache(
    key: string,
): Promise<BrowseImageCacheEntry | null> {
    const quota = await openCache();
    const entry = await readCachedEntry(quota, key);
    recordBrowseImageCacheResult(entry ? "hit" : "miss");
    return entry;
}

async function readCachedEntry(
    quota: BrowseImageCacheQuota,
    key: string,
): Promise<BrowseImageCacheEntry | null> {
    const { imagePath, metaPath } = browseImageCachePaths(quota.dir, key);
    try {
        const { size } = await fs.stat(imagePath);
        const contentType = await readContentType(metaPath);
        const accessedMs = await touchCachePair(imagePath, metaPath);
        const bytes = size + Buffer.byteLength(contentType);
        quota.recordAccess(key, bytes, accessedMs);
        return { filePath: imagePath, contentType };
    } catch (error) {
        if (isMissingFileError(error)) return null;
        throw error;
    }
}

async function readContentType(metaPath: string): Promise<string> {
    try {
        return (await fs.readFile(metaPath, "utf8")).trim() || "image/jpeg";
    } catch (error) {
        if (!isMissingFileError(error)) {
            browseImageCacheLogger.warn("Failed to read cache metadata", {
                metaPath,
                error,
            });
        }
        return "image/jpeg";
    }
}

/** Stores the current time as the last access and returns it. */
async function touchCachePair(
    imagePath: string,
    metaPath: string,
): Promise<number> {
    const now = new Date();
    const results = await Promise.allSettled([
        fs.utimes(imagePath, now, now),
        fs.utimes(metaPath, now, now),
    ]);
    const imageTouch = results[0];
    if (imageTouch.status === "rejected") throw imageTouch.reason;
    return now.getTime();
}

/**
 * Stores a fetched image. The response waits for this short write: it serves
 * the same root-pinned file as a hit, and no image waits in memory behind a
 * slow disk.
 */
async function writeCacheEntry(
    key: string,
    buffer: Buffer,
    contentType: string,
): Promise<BrowseImageCacheEntry | null> {
    const quota = await openCache();
    const existing = await readCachedEntry(quota, key);
    if (existing) return existing;
    const incomingBytes = buffer.length + Buffer.byteLength(contentType);
    if (!(await quota.reserve(key, incomingBytes))) {
        browseImageCacheLogger.warn("Image exceeds configured cache quota", {
            incomingBytes,
        });
        return null;
    }
    const entry = await persistCacheEntry(quota.dir, key, buffer, contentType);
    if (entry) await quota.commit(key, incomingBytes);
    else quota.release(key);
    return entry;
}

async function persistCacheEntry(
    dir: string,
    key: string,
    buffer: Buffer,
    contentType: string,
): Promise<BrowseImageCacheEntry | null> {
    const { imagePath, metaPath } = browseImageCachePaths(dir, key);
    const tempId = `${key}.${process.pid}.${crypto.randomUUID()}`;
    const imageTempPath = path.join(dir, `${tempId}.img.tmp`);
    const metaTempPath = path.join(dir, `${tempId}.meta.tmp`);
    try {
        await fs.writeFile(imageTempPath, buffer, { flag: "wx" });
        await fs.writeFile(metaTempPath, contentType, { flag: "wx" });
        await fs.rename(metaTempPath, metaPath);
        await fs.rename(imageTempPath, imagePath);
        return { filePath: imagePath, contentType };
    } catch (error) {
        browseImageCacheLogger.error("Failed to write cache entry", { error });
        await Promise.allSettled([
            removeFileIfPresent(imageTempPath),
            removeFileIfPresent(metaTempPath),
            removeFileIfPresent(metaPath),
        ]);
        return null;
    }
}

/**
 * Fetches an external image via the shared image proxy, writes it to disk cache
 * atomically (write-to-temp then rename), and returns the cache entry — or null on failure.
 */
export async function fetchAndCacheBrowseImage(
    url: string,
): Promise<BrowseImageCacheEntry | null> {
    const key = browseImageCacheKey(url);
    return coalesceInFlightByKey(inFlightFetches, key, () =>
        fetchAndCacheBrowseImageOnce(url, key),
    );
}

async function fetchAndCacheBrowseImageOnce(
    url: string,
    key: string,
): Promise<BrowseImageCacheEntry | null> {
    const result = await fetchExternalImage({ url });
    if (!result.ok) {
        browseImageCacheLogger.warn("Failed to fetch image", {
            status: result.status,
            message: result.message,
            url,
        });
        return null;
    }

    const contentType = resolveImageContentType(result.contentType, url);
    if (!contentType || !isImageSizeAllowed(result.buffer.length, url)) {
        return null;
    }
    return writeCacheEntry(key, result.buffer, contentType);
}

function resolveImageContentType(
    contentType: string | null | undefined,
    url: string,
): string | null {
    const resolved = contentType ?? "";
    if (resolved && !resolved.startsWith("image/")) {
        browseImageCacheLogger.warn("Rejected non-image content type", {
            contentType: resolved,
            url,
        });
        return null;
    }
    return resolved || "image/jpeg";
}

function isImageSizeAllowed(bytes: number, url: string): boolean {
    if (bytes < MIN_IMAGE_BYTES) {
        browseImageCacheLogger.warn("Rejected tiny image response", {
            bytes,
            url,
        });
        return false;
    }
    if (bytes > MAX_IMAGE_BYTES) {
        browseImageCacheLogger.warn("Rejected oversized image response", {
            bytes,
            url,
        });
        return false;
    }
    return true;
}
