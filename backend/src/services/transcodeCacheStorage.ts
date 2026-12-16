/**
 * Storage common to the local and peer caches. Each producer owns freshness.
 * Only delete the file after winning the conditional removal of its database row.
 */
import { promises as fs } from "fs";
import { join } from "node:path";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../utils/db";
import { AppError, ErrorCategory, ErrorCode } from "../utils/errors";
import { logger } from "../utils/logger";

const log = logger.child("TranscodeCache");
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
/** File identity used to conditionally touch or retire a generation. */
export const transcodeEntry = z.object({
    id: z.string().min(1),
    cachePath: z.string(),
    // Keep negative legacy sizes only to retire the exact stale generation.
    cacheSize: z.bigint(),
    lastAccessed: z.date(),
});
type Entry = z.infer<typeof transcodeEntry>;

type NewTranscode = {
    trackId: string;
    quality: string;
    cachePath: string;
    cacheSize: bigint;
    sourceModified: Date;
};

interface Publication {
    root: string;
    existing: () => Promise<string | null>;
    checkSource?: () => Promise<void>;
}

/** Distinguish an absent file from a permission or storage failure. */
export function missingCacheFile(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
    );
}

/** Remove a service-owned attempt or a retired cache file without exposing paths in logs. */
export async function unlinkCacheFile(file: string): Promise<void> {
    try {
        await fs.unlink(file);
    } catch (error) {
        if (!missingCacheFile(error))
            log.warn("Unable to remove a transcode artifact");
    }
}

/** Retire only the observed cache generation, including its last access time. */
export async function retireTranscode(
    root: string,
    snapshot: Entry,
): Promise<boolean> {
    const { id, cachePath, lastAccessed, cacheSize } = snapshot;
    const removed = await prisma.transcodedFile.deleteMany({
        where: { id, cachePath, lastAccessed, cacheSize },
    });
    if (removed.count !== 1) return false;
    await unlinkRetiredTranscode(root, cachePath);
    return true;
}

/** Remove an owned filename only after the cache record has been retired. */
export async function unlinkRetiredTranscode(
    root: string,
    cachePath: string,
): Promise<void> {
    if (/^[a-zA-Z0-9_-]{1,224}\.(?:mp3|audio)$/.test(cachePath)) {
        await unlinkCacheFile(join(root, cachePath));
    } else {
        log.warn("Skipped unsafe cache filename");
    }
}

/** Touch the observed generation only while any supplied catalog condition holds. */
export async function touchTranscode(
    root: string,
    row: Entry,
    track?: Prisma.TrackWhereInput,
): Promise<string | null> {
    const { id, cachePath, cacheSize } = row;
    const touched = await prisma.transcodedFile.updateMany({
        where: {
            id,
            cachePath,
            cacheSize,
            ...(track && { track: { is: track } }),
        },
        data: { lastAccessed: new Date() },
    });
    return touched.count === 1 ? join(root, cachePath) : null;
}

async function insertTranscode(data: NewTranscode): Promise<boolean> {
    try {
        const result = await prisma.transcodedFile.createMany({
            data,
            skipDuplicates: true,
        });
        return result.count === 1;
    } catch {
        throw new AppError(
            ErrorCode.DB_QUERY_ERROR,
            ErrorCategory.RECOVERABLE,
            "Failed to save transcode record",
            { trackId: data.trackId, quality: data.quality },
        );
    }
}

/** Reuse a competing complete fill. Retry once if its record disappeared. */
export async function publishTranscode(
    data: NewTranscode,
    options: Publication,
): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
        await options.checkSource?.();
        if (await insertTranscode(data)) {
            try {
                await options.checkSource?.();
                return join(options.root, data.cachePath);
            } catch (error) {
                await prisma.transcodedFile.deleteMany({
                    where: { cachePath: data.cachePath },
                });
                throw error;
            }
        }
        const winner = await options.existing();
        if (winner) return winner;
    }
    throw new AppError(
        ErrorCode.TRANSCODE_FAILED,
        ErrorCategory.RECOVERABLE,
        "Transcode cache changed during publication",
    );
}

/** Compute encoded size in the database without loading the entire cache index. */
export async function transcodeCacheBytes(): Promise<bigint> {
    const { _sum } = await prisma.transcodedFile.aggregate({
        where: { cacheSize: { gt: 0n } },
        _sum: { cacheSize: true },
    });
    return _sum.cacheSize ?? 0n;
}

async function evictPage(root: string, targetBytes: bigint): Promise<boolean> {
    const rows = await prisma.transcodedFile.findMany({
        orderBy: [{ lastAccessed: "asc" }, { id: "asc" }],
        select: {
            id: true,
            cachePath: true,
            cacheSize: true,
            lastAccessed: true,
        },
        take: PAGE_SIZE,
    });
    if (!rows.length) return false;
    // A competing pass may already have retired an entire page. Observe
    // its progress after choosing candidates, and stop on any lost race.
    let excess = (await transcodeCacheBytes()) - targetBytes;
    for (const row of rows) {
        if (excess <= 0) return false;
        const entry = transcodeEntry.parse(row);
        if (!(await retireTranscode(root, entry))) return false;
        if (entry.cacheSize > 0n) excess -= entry.cacheSize;
    }
    return excess > 0;
}

/** Bound work per eviction pass. Recheck outstanding capacity on the next admission. */
export async function evictTranscodesToTarget(
    root: string,
    targetBytes: bigint,
): Promise<void> {
    if (targetBytes < 0n) throw new RangeError("Invalid cache target");
    for (let page = 0; page < MAX_PAGES; page++) {
        if (!(await evictPage(root, targetBytes))) return;
    }
    log.warn("Transcode eviction reached its page limit");
}
