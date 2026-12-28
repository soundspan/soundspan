/**
 * Keeps the browse image cache directory within its limits.
 *
 * Several backend processes can share the directory, so the in-memory index is
 * only a hint and the files are the authority. A victim is checked on disk
 * before it is removed, and a periodic background sync finds the images that
 * other processes wrote. Only the first writes after a start wait for a read of
 * the whole directory, because the eviction order comes from the file times.
 */
import { promises as fs } from "fs";
import path from "path";
import { logger } from "../utils/logger";

const CACHE_FILE_PATTERN = /^([a-f0-9]{64})\.(img|meta)$/;
/**
 * Share of either limit that a process writes before it syncs again. It bounds
 * how far each process can push a shared directory over the limits.
 */
const SYNC_WRITE_FRACTION = 1 / 32;
/**
 * A write takes seconds at most. An older temp file, or metadata without an
 * image, belongs to a process that stopped during its write.
 */
const ABANDONED_FILE_AGE_MS = 60 * 60 * 1000;
const quotaLogger = logger.child("BrowseImageCacheQuota");

/** Limits for the images and metadata files in the cache directory. */
export interface BrowseImageCacheLimits {
    maxBytes: number;
    maxEntries: number;
}

interface IndexedImage {
    totalBytes: number;
    lastAccessedMs: number;
}

/** Returns the image and metadata paths of one cache key. */
export function browseImageCachePaths(
    dir: string,
    key: string,
): { imagePath: string; metaPath: string } {
    return {
        imagePath: path.join(dir, `${key}.img`),
        metaPath: path.join(dir, `${key}.meta`),
    };
}

/** Distinguishes an absent file from a permission or storage failure. */
export function isMissingFileError(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Removes a file and accepts that another process removed it first. */
export async function removeFileIfPresent(filePath: string): Promise<void> {
    try {
        await fs.unlink(filePath);
    } catch (error) {
        if (!isMissingFileError(error)) throw error;
    }
}

async function statIfPresent(filePath: string) {
    try {
        return await fs.stat(filePath);
    } catch (error) {
        if (isMissingFileError(error)) return null;
        throw error;
    }
}

/** Tracks one cache directory and evicts its least-recently-used images. */
export class BrowseImageCacheQuota {
    /** Iteration order breaks ties between equal access times. */
    private readonly images = new Map<string, IndexedImage>();
    /** Images that are being written. Evicting one could remove a new file. */
    private readonly pendingKeys = new Set<string>();
    /** Images that are being removed. A sync can still see their files. */
    private readonly evictingKeys = new Set<string>();
    private totalBytes = 0;
    private hasSynced = false;
    private activeSync: Promise<void> | null = null;
    private writesSinceSync = 0;
    private bytesSinceSync = 0;

    constructor(
        readonly dir: string,
        private readonly limits: () => BrowseImageCacheLimits,
    ) {}

    /**
     * Updates an indexed image to the size and the access time that it has on
     * disk. An unknown image waits for the next sync, so lookups alone cannot
     * grow the index.
     */
    recordAccess(key: string, bytes: number, accessedMs: number): void {
        if (this.images.has(key)) this.record(key, bytes, accessedMs);
    }

    /** Reads the directory for the first time. Failures are only logged. */
    startFirstSync(): void {
        if (!this.hasSynced) void this.startSync();
    }

    /**
     * Counts an image that is about to be written and evicts others to make
     * room. Returns false when the image alone exceeds the limits. Without a
     * completed sync, the limits apply to the images that this process knows.
     */
    async reserve(key: string, bytes: number): Promise<boolean> {
        const { maxBytes, maxEntries } = this.limits();
        if (bytes > maxBytes || maxEntries < 1) return false;
        if (!this.hasSynced) await this.startSync();
        this.pendingKeys.add(key);
        this.record(key, bytes, Date.now());
        try {
            await this.evictToLimits();
        } catch (error) {
            this.release(key);
            throw error;
        }
        return true;
    }

    /**
     * Confirms a finished write. When the writes in progress alone exceed the
     * limits, no reservation can make enough room, so this restores the limits.
     */
    async commit(key: string, bytes: number): Promise<void> {
        this.pendingKeys.delete(key);
        this.record(key, bytes, Date.now());
        this.writesSinceSync += 1;
        this.bytesSinceSync += bytes;
        await this.evictToLimits(key);
        this.startSyncIfDue();
    }

    /** Stops counting an image whose write failed. */
    release(key: string): void {
        this.pendingKeys.delete(key);
        this.forget(key);
    }

    private record(key: string, bytes: number, accessedMs: number): void {
        const known = this.images.get(key);
        this.forget(key);
        this.images.set(key, {
            totalBytes: bytes,
            lastAccessedMs: Math.max(accessedMs, known?.lastAccessedMs ?? 0),
        });
        this.totalBytes += bytes;
    }

    private forget(key: string): void {
        this.totalBytes -= this.images.get(key)?.totalBytes ?? 0;
        this.images.delete(key);
    }

    private isOverLimits(): boolean {
        const { maxBytes, maxEntries } = this.limits();
        return this.images.size > maxEntries || this.totalBytes > maxBytes;
    }

    /**
     * Evicts until the index is within the limits. An image that another
     * process used returns to the index once with its later time, so twice the
     * index size bounds the checks. A finished write keeps its own image, which
     * can look old when the clock of another process is ahead. An image that
     * cannot be removed is skipped, and the error is thrown only when no other
     * image makes room.
     */
    private async evictToLimits(keepKey?: string): Promise<void> {
        const skipped = new Set(keepKey === undefined ? [] : [keepKey]);
        const failures: unknown[] = [];
        const maxChecks = this.images.size * 2;
        for (let checks = 0; checks < maxChecks; checks += 1) {
            if (!this.isOverLimits()) return;
            const key = this.leastRecentlyUsedKey(skipped);
            if (key === null) break;
            try {
                await this.evict(key);
            } catch (error) {
                skipped.add(key);
                failures.push(error);
            }
        }
        if (failures.length > 0 && this.isOverLimits()) throw failures[0];
    }

    private leastRecentlyUsedKey(skipped: Set<string>): string | null {
        let oldestKey: string | null = null;
        let oldestMs = Infinity;
        for (const [key, { lastAccessedMs }] of this.images) {
            if (skipped.has(key) || this.pendingKeys.has(key)) continue;
            if (lastAccessedMs < oldestMs) {
                oldestKey = key;
                oldestMs = lastAccessedMs;
            }
        }
        return oldestKey;
    }

    /**
     * The image leaves the index before the first await, so concurrent
     * evictions never pick the same one. A failed eviction puts it back.
     */
    private async evict(key: string): Promise<void> {
        const victim = this.images.get(key);
        if (!victim) return;
        this.forget(key);
        this.evictingKeys.add(key);
        try {
            const onDisk = await this.readFromDisk(key);
            if (!onDisk) return;
            if (onDisk.lastAccessedMs > victim.lastAccessedMs) {
                this.record(key, onDisk.totalBytes, onDisk.lastAccessedMs);
                return;
            }
            await this.removeFromDisk(key);
        } catch (error) {
            if (!this.images.has(key)) {
                this.record(key, victim.totalBytes, victim.lastAccessedMs);
            }
            throw error;
        } finally {
            this.evictingKeys.delete(key);
        }
    }

    /** Metadata that stays behind without its image is removed by a later sync. */
    private async removeFromDisk(key: string): Promise<void> {
        const { imagePath, metaPath } = browseImageCachePaths(this.dir, key);
        await removeFileIfPresent(imagePath);
        await removeFileIfPresent(metaPath).catch((error: unknown) => {
            quotaLogger.warn("Failed to remove metadata of an evicted image", {
                error,
            });
        });
    }

    private async readFromDisk(key: string): Promise<IndexedImage | null> {
        const { imagePath, metaPath } = browseImageCachePaths(this.dir, key);
        const [image, meta] = await Promise.all([
            statIfPresent(imagePath),
            statIfPresent(metaPath),
        ]);
        if (!image) return null;
        return {
            totalBytes: image.size + (meta?.size ?? 0),
            // Index times are whole milliseconds. Do not let a fraction look newer.
            lastAccessedMs: Math.floor(
                Math.max(image.mtimeMs, meta?.mtimeMs ?? 0),
            ),
        };
    }

    private startSyncIfDue(): void {
        if (this.isSyncDue()) void this.startSync();
    }

    private isSyncDue(): boolean {
        const { maxBytes, maxEntries } = this.limits();
        return (
            this.writesSinceSync >= maxEntries * SYNC_WRITE_FRACTION ||
            this.bytesSinceSync >= maxBytes * SYNC_WRITE_FRACTION
        );
    }

    /**
     * Joins the running sync or starts one. The promise never rejects. Other
     * processes can write after the directory was listed, so enough own writes
     * in that time start another sync. A failure waits for the next write.
     */
    private startSync(): Promise<void> {
        this.activeSync ??= this.trySync().then((synced) => {
            this.activeSync = null;
            if (synced) this.startSyncIfDue();
        });
        return this.activeSync;
    }

    private async trySync(): Promise<boolean> {
        this.writesSinceSync = 0;
        this.bytesSinceSync = 0;
        try {
            await this.syncWithDisk();
            return true;
        } catch (error) {
            quotaLogger.warn("Failed to sync with the cache directory", {
                error,
            });
            return false;
        }
    }

    /**
     * Reads the directory once and checks only the images that differ from the
     * index. The checks run one at a time to leave file threads for requests.
     */
    private async syncWithDisk(): Promise<void> {
        const fileNames = await this.listFileNames();
        const imageKeys = new Set<string>();
        for (const fileName of fileNames) {
            const match = CACHE_FILE_PATTERN.exec(fileName);
            if (match?.[2] === "img") imageKeys.add(match[1]);
        }
        const appeared = [...imageKeys].filter((key) => !this.images.has(key));
        const vanished = [...this.images.keys()].filter(
            (key) => !imageKeys.has(key),
        );
        await this.syncEach([...appeared, ...vanished], (key) =>
            this.refresh(key),
        );
        this.hasSynced = true;
        const leftovers = fileNames.filter((fileName) => {
            const match = CACHE_FILE_PATTERN.exec(fileName);
            const isOrphan = match?.[2] === "meta" && !imageKeys.has(match[1]);
            return isOrphan || fileName.endsWith(".tmp");
        });
        await this.syncEach(leftovers, (fileName) =>
            this.removeIfAbandoned(fileName),
        );
        await this.evictToLimits();
    }

    /** Continues after a failure, so one bad file cannot stop every sync. */
    private async syncEach(
        names: string[],
        work: (name: string) => Promise<void>,
    ): Promise<void> {
        let failures = 0;
        let lastError: unknown;
        for (const name of names) {
            try {
                await work(name);
            } catch (error) {
                failures += 1;
                lastError = error;
            }
        }
        if (failures === 0) return;
        quotaLogger.warn("Failed to sync some browse image cache files", {
            failures,
            error: lastError,
        });
    }

    private async listFileNames(): Promise<string[]> {
        try {
            const entries = await fs.readdir(this.dir, { withFileTypes: true });
            return entries
                .filter((entry) => entry.isFile())
                .map((entry) => entry.name);
        } catch (error) {
            if (isMissingFileError(error)) return [];
            throw error;
        }
    }

    /** Leaves an image alone that a write or an eviction changes meanwhile. */
    private async refresh(key: string): Promise<void> {
        if (this.pendingKeys.has(key) || this.evictingKeys.has(key)) return;
        const known = this.images.get(key);
        const onDisk = await this.readFromDisk(key);
        if (this.images.get(key) !== known) return;
        if (onDisk) this.record(key, onDisk.totalBytes, onDisk.lastAccessedMs);
        else this.forget(key);
    }

    private async removeIfAbandoned(fileName: string): Promise<void> {
        const filePath = path.join(this.dir, fileName);
        const stat = await statIfPresent(filePath);
        if (!stat || Date.now() - stat.mtimeMs < ABANDONED_FILE_AGE_MS) return;
        await removeFileIfPresent(filePath);
    }
}
