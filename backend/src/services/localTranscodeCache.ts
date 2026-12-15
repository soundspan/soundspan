/**
 * The local stream owns source freshness. The cache index stores output bytes
 * separately from a versioned digest of the source identity, size and timestamp.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "fs";
import { join, resolve } from "node:path";
import { safeResolvePath } from "../utils/safeResolvePath";
import { z } from "zod";
import { prisma } from "../utils/db";
import { AppError, ErrorCategory, ErrorCode } from "../utils/errors";
import { logger } from "../utils/logger";
import { buildSha256CacheKey } from "./cacheHelpers";
import {
    missingCacheFile,
    publishTranscode,
    retireTranscode,
    touchTranscode,
    transcodeEntry,
    unlinkCacheFile,
} from "./transcodeCacheStorage";
import type { Quality } from "./audioStreaming";

const log = logger.child("LocalTranscode");
const MAX_OUTPUT_BYTES = 2_147_483_647; // TranscodedFile.cacheSize is a PostgreSQL integer.
const localEntry = transcodeEntry.extend({
    sourceModified: z.date(),
    track: z.object({ filePath: z.string().nullable() }),
});
type LocalEntry = z.infer<typeof localEntry>;
type Source = Readonly<{ size: bigint; mtimeNs: bigint }>;
type Location = Readonly<{
    root: string;
    musicRoot: string;
    trackId: string;
    quality: Quality;
    sourcePath: string;
}>;

/** Snapshot shared by the cache lookup, the queue and the publishing attempt. */
export type LocalTranscode = Location & {
    readonly source: Source;
    readonly prefix: string;
    readonly sourceModified: Date;
};

function unavailable(): AppError {
    return new AppError(
        ErrorCode.FILE_NOT_FOUND,
        ErrorCategory.RECOVERABLE,
        "Track not available",
        undefined,
        404,
    );
}

function invalidOutput(): AppError {
    return new AppError(
        ErrorCode.TRANSCODE_FAILED,
        ErrorCategory.RECOVERABLE,
        "Could not produce a complete transcode for the current track",
    );
}

/** Read exact filesystem metadata even when the catalog still describes a previous recording. */
export async function readLocalSource(file: string): Promise<Source> {
    try {
        const stats = await fs.stat(file, { bigint: true });
        if (!stats.isFile()) throw unavailable();
        return { size: stats.size, mtimeNs: stats.mtimeNs };
    } catch (error) {
        if (missingCacheFile(error)) throw unavailable();
        throw error;
    }
}

/** Form a versioned local cache key without reading the file contents. */
export function identifyLocalTranscode(
    location: Location,
    source: Source,
): LocalTranscode {
    const { trackId, quality, sourcePath } = location;
    const identity = JSON.stringify([
        trackId,
        quality,
        sourcePath,
        String(source.size),
        String(source.mtimeNs),
    ]);
    const digest = buildSha256CacheKey({ identity, length: 64 });
    return {
        ...location,
        source,
        prefix: "local-v1-" + digest + "-",
        sourceModified: new Date(Number(source.mtimeNs / 1_000_000n)),
    };
}

async function requireCurrentSource(input: LocalTranscode): Promise<void> {
    const current = await readLocalSource(input.sourcePath);
    if (
        current.size !== input.source.size ||
        current.mtimeNs !== input.source.mtimeNs
    )
        throw invalidOutput();
}

async function validOutput(
    input: LocalTranscode,
    row: LocalEntry,
): Promise<boolean> {
    if (
        row.sourceModified.getTime() !== input.sourceModified.getTime() ||
        !row.cachePath.startsWith(input.prefix) ||
        !/^[a-f0-9-]{36}\.mp3$/.test(
            row.cachePath.slice(input.prefix.length),
        ) ||
        row.cacheSize <= 0
    )
        return false;
    try {
        const stats = await fs.lstat(join(input.root, row.cachePath));
        return stats.isFile() && stats.size === row.cacheSize;
    } catch (error) {
        if (missingCacheFile(error)) return false;
        throw error;
    }
}

/** Return a validated local hit, or retire the observed generation on a miss. */
export async function getCachedLocalTranscode(
    input: LocalTranscode,
): Promise<string | null> {
    const { trackId, quality, root } = input;
    const cached = await prisma.transcodedFile.findFirst({
        where: { trackId, quality },
        select: {
            id: true,
            cachePath: true,
            cacheSize: true,
            sourceModified: true,
            lastAccessed: true,
            track: { select: { filePath: true } },
        },
    });
    if (!cached) return null;
    const row = localEntry.parse(cached);
    checkBinding(input, row.track.filePath);
    const valid = await validOutput(input, row);
    // An old request must never retire a replacement read after a source change.
    if (!valid) {
        await requireCurrentSource(input);
        await retireTranscode(root, row);
        log.debug("Local transcode invalidated");
        return null;
    }
    const path = await touchTranscode(root, row);
    if (path) await requireCurrentSource(input);
    return path;
}

function checkBinding(
    input: LocalTranscode,
    filePath: string | null | undefined,
): void {
    if (
        !filePath ||
        safeResolvePath(input.musicRoot, filePath.replace(/\\/g, "/")) !==
            resolve(input.sourcePath)
    )
        throw unavailable();
}

async function checkPublication(input: LocalTranscode): Promise<void> {
    const track = await prisma.track.findUnique({
        where: { id: input.trackId },
        select: { filePath: true },
    });
    checkBinding(input, track?.filePath);
    await requireCurrentSource(input);
}

async function encodeCurrent(
    input: LocalTranscode,
    temporary: string,
    encode: (file: string) => Promise<void>,
): Promise<number> {
    await requireCurrentSource(input);
    try {
        await encode(temporary);
    } catch (error) {
        // FFmpeg can fail after a source has disappeared. Preserve an
        // ordinary encoder error when the original file is still present.
        await readLocalSource(input.sourcePath);
        throw error;
    }
    const stats = await fs.lstat(temporary);
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_OUTPUT_BYTES)
        throw invalidOutput();
    await requireCurrentSource(input);
    return stats.size;
}

/** Encode privately and expose only a complete output for the current source. */
export async function fillLocalTranscode(
    input: LocalTranscode,
    encode: (temporaryPath: string) => Promise<void>,
): Promise<string> {
    const name = input.prefix + randomUUID() + ".mp3";
    const output = join(input.root, name);
    const temporary = output + ".part";
    let owned: string | null = temporary;
    try {
        const cacheSize = await encodeCurrent(input, temporary, encode);
        await fs.rename(temporary, output);
        owned = output;
        const { trackId, quality, sourceModified, root } = input;
        const winner = await publishTranscode(
            { trackId, quality, sourceModified, cachePath: name, cacheSize },
            {
                root,
                existing: () => getCachedLocalTranscode(input),
                checkSource: () => checkPublication(input),
            },
        );
        if (winner === output) owned = null;
        return winner;
    } finally {
        if (owned) await unlinkCacheFile(owned);
    }
}
