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

function peerPrefix(
    { trackId, peerId, remoteId }: PeerTrack,
    quality: string,
    { audioHash, fileModified }: z.infer<typeof revision>,
): string {
    const identity = JSON.stringify([
        trackId,
        peerId,
        remoteId,
        quality,
        audioHash,
        audioHash ? null : fileModified.getTime(),
    ]);
    const digest = buildSha256CacheKey({ identity, length: 64 });
    return "peer-v1-" + digest + "-";
}

// One 500-track page, at most one entry per track and quality.
const MAX_PAGE_TRACKS: typeof import("./federationClient").MAX_PAGE_ITEMS = 500;
const MAX_PAGE_FILES = MAX_PAGE_TRACKS * 4;

async function collectStaleFills(
    transaction: Prisma.TransactionClient,
    trackIds: readonly string[],
): Promise<string[]> {
    const files = await transaction.transcodedFile.findMany({
        where: {
            trackId: { in: [...trackIds] },
            track: { is: { origin: "FEDERATED" } },
        },
        select: {
            id: true,
            cachePath: true,
            trackId: true,
            quality: true,
            track: {
                select: {
                    peerId: true,
                    remoteId: true,
                    audioHash: true,
                    fileModified: true,
                },
            },
        },
        take: MAX_PAGE_FILES,
    });
    const stale = files.filter(({ trackId, quality, cachePath, track }) => {
        const { peerId, remoteId } = track;
        if (!peerId || !remoteId) return false;
        const prefix = peerPrefix(
            { trackId, peerId, remoteId },
            quality,
            revision.parse(track),
        );
        return !cachePath.startsWith(prefix);
    });
    if (!stale.length) return [];
    const result = await transaction.transcodedFile.deleteMany({
        where: { id: { in: stale.map((row) => row.id) } },
    });
    if (result.count !== stale.length) throw changedRecording();
    return stale.map((row) => row.cachePath);
}

/** Collect late fills from a prior recording without retiring the new generation. */
export async function retireStalePeerFills(
    trackIds: readonly string[],
): Promise<string[]> {
    if (!trackIds.length) return [];
    if (trackIds.length > MAX_PAGE_TRACKS)
        throw new RangeError("Peer cache page exceeds the track bound");
    return prisma.$transaction((tx) => collectStaleFills(tx, trackIds), {
        isolationLevel: "RepeatableRead",
    });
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
    const prefix = peerPrefix(input, quality, { audioHash, fileModified });
    const guard = { ...where, audioHash, ...(!audioHash && { fileModified }) };
    return { ...input, prefix, guard };
}

async function checkSource(input: PeerTranscode): Promise<void> {
    if ((await identifyPeerTranscode(input)).prefix !== input.prefix)
        throw changedRecording();
}

async function completeFile(
    input: PeerTranscode,
    name: string,
    size: bigint,
): Promise<boolean> {
    if (
        !name.startsWith(input.prefix) ||
        !/^[a-f0-9-]{36}\.audio$/.test(name.slice(input.prefix.length)) ||
        size <= 0n
    )
        return false;
    try {
        const file = await fs.lstat(join(input.root, name), { bigint: true });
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
    const file = await fs.lstat(join(root, cachePath), { bigint: true });
    if (!file.isFile() || file.size <= 0n) throw changedRecording();
    return publishTranscode(
        {
            trackId,
            quality,
            sourceModified,
            cachePath,
            cacheSize: file.size,
        },
        {
            root,
            checkSource: () => checkSource(input),
            existing: () => getCachedPeerTranscode(input, input.prefix),
        },
    );
}
