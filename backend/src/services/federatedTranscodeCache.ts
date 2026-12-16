import { promises as fs } from "fs";
import { join } from "node:path";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../utils/db";
import { AppError, ErrorCategory, ErrorCode } from "../utils/errors";
import type { Quality } from "./audioStreaming";
import { buildSha256CacheKey } from "./cacheHelpers";
import {
    missingCacheFile,
    publishTranscode,
    retireTranscode,
    touchTranscode,
    transcodeEntry,
} from "./transcodeCacheStorage";

/** Catalog binding captured by the caller before opening the peer stream. */
export type PeerTrack = Readonly<{
    trackId: string;
    peerId: string;
    remoteId: string;
}>;

type Location = PeerTrack & {
    readonly root: string;
    readonly quality: Quality;
};

/** Generation shared by the peer lookup, in-flight request and publication. */
export type PeerTranscode = Location & {
    readonly prefix: string;
    readonly guard: Prisma.TrackWhereInput;
};

const revision = z.object({
    audioHash: z.string().nullable(),
    fileModified: z.date(),
});

function changedRecording(): AppError {
    return new AppError(
        ErrorCode.TRANSCODE_FAILED,
        ErrorCategory.RECOVERABLE,
        "Peer recording changed during playback",
    );
}

/** Prefer the peer audio hash. A peer without hashes supplies only its catalog time. */
export async function identifyPeerTranscode(
    input: Location,
): Promise<PeerTranscode> {
    const { trackId, peerId, remoteId, quality } = input;
    const where = {
        id: trackId,
        peerId,
        remoteId,
        origin: "FEDERATED",
        removedAt: null,
    } as const;
    const track = await prisma.track.findUnique({
        where,
        select: { audioHash: true, fileModified: true },
    });
    if (!track) throw changedRecording();
    const { audioHash, fileModified } = revision.parse(track);
    const identity = JSON.stringify([
        trackId,
        peerId,
        remoteId,
        quality,
        audioHash,
        audioHash ? null : fileModified.getTime(),
    ]);
    const digest = buildSha256CacheKey({ identity, length: 64 });
    const guard = { ...where, audioHash, ...(!audioHash && { fileModified }) };
    return { ...input, prefix: "peer-v1-" + digest + "-", guard };
}

async function checkSource(input: PeerTranscode): Promise<void> {
    if ((await identifyPeerTranscode(input)).prefix !== input.prefix)
        throw changedRecording();
}

async function completeFile(
    input: PeerTranscode,
    name: string,
    size: number,
): Promise<boolean> {
    if (
        !name.startsWith(input.prefix) ||
        !/^[a-f0-9-]{36}\.audio$/.test(name.slice(input.prefix.length)) ||
        size <= 0
    )
        return false;
    try {
        const file = await fs.lstat(join(input.root, name));
        return file.isFile() && file.size === size;
    } catch (error) {
        if (missingCacheFile(error)) return false;
        throw error;
    }
}

/** Resolve one generation. A stale request must leave a newer winner alone. */
export async function getCachedPeerTranscode(
    location: Location,
    expectedPrefix?: string,
): Promise<string | null> {
    const { trackId, quality, root } = location;
    const cached = await prisma.transcodedFile.findFirst({
        where: { trackId, quality },
        select: {
            id: true,
            cachePath: true,
            cacheSize: true,
            lastAccessed: true,
        },
    });
    if (!cached) return null;
    const row = transcodeEntry.parse(cached);
    const input = await identifyPeerTranscode(location);
    if (expectedPrefix && input.prefix !== expectedPrefix)
        throw changedRecording();
    if (!(await completeFile(input, row.cachePath, row.cacheSize))) {
        await retireTranscode(root, row);
        return null;
    }
    const path = await touchTranscode(root, row, input.guard);
    if (!path) await checkSource(input);
    return path;
}

/** Check the source on both sides of inserting a private peer generation. */
export async function publishPeerTranscode(
    input: PeerTranscode,
    cachePath: string,
    sourceModified: Date,
): Promise<string> {
    const { trackId, quality, root } = input;
    const file = await fs.lstat(join(root, cachePath));
    if (!file.isFile() || file.size <= 0) throw changedRecording();
    return publishTranscode(
        { trackId, quality, sourceModified, cachePath, cacheSize: file.size },
        {
            root,
            checkSource: () => checkSource(input),
            existing: () => getCachedPeerTranscode(input, input.prefix),
        },
    );
}
