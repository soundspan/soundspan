/**
 * deviceTrackFile — describes local recordings to devices that save them, and
 * reads them one part at a time.
 *
 * A version has two halves. The first identifies the source recording, and
 * the second identifies the exact file that is served. A transfer needs both,
 * because parts of two encodes of one recording do not form a playable file.
 * A saved file needs only the first: the server deletes and rebuilds cached
 * encodes, which does not make a complete copy on a device stale.
 */
import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import { config } from "../config";
import { prisma } from "../utils/db";
import { AppError, ErrorCode } from "../utils/errors";
import { numericBytes } from "../utils/recordingBytes";
import {
    LOCAL_TRACK_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { AudioStreamingService, type Quality } from "./audioStreaming";
import { buildSha256CacheKey } from "./cacheHelpers";
import { readLocalSource } from "./localTranscodeCache";
import { resolveMusicPath, resolveServedFile } from "./localTrackFile";
import { missingCacheFile } from "./transcodeCacheStorage";

/** Every part except the last has exactly this many bytes. */
export const DEVICE_PART_BYTES = 4 * 1024 * 1024;
const DIGEST_LENGTH = 32;
const RECONCILE_CONCURRENCY = 16;

/** What a device needs to know before it requests parts. */
export interface DeviceFileDescription {
    trackId: string;
    version: string;
    byteLength: number;
    mimeType: string;
    /** Quality of the served file. "original" when no encode was needed. */
    quality: Quality;
    partSize: number;
    partCount: number;
}

/** One part, or the reason why the device must not use this version. */
export type DevicePartResult =
    | { status: "ok"; bytes: Buffer; sha256: string }
    | { status: "missing" | "changed" | "outOfRange" };

/** State of a saved file compared with the library. */
export type SavedFileStatus = "ok" | "changed" | "removed";

interface Recording {
    trackId: string;
    fileModified: Date;
    absolutePath: string;
    sourceDigest: string;
}

interface FileIdentity {
    size: bigint;
    mtimeNs: bigint;
}

type ServedRecording = {
    filePath: string;
    mimeType: string;
    quality: Quality;
};

const digest = (parts: ReadonlyArray<string>) =>
    buildSha256CacheKey({
        identity: JSON.stringify(parts),
        length: DIGEST_LENGTH,
    });

function isMissingFile(error: unknown): boolean {
    return (
        missingCacheFile(error) ||
        (error instanceof AppError && error.code === ErrorCode.FILE_NOT_FOUND)
    );
}

function toVersion(
    recording: Recording,
    served: ServedRecording,
    { size, mtimeNs }: FileIdentity,
): string {
    const servedDigest = digest([
        basename(served.filePath),
        String(size),
        String(mtimeNs),
        served.quality,
    ]);
    return `${recording.sourceDigest}-${servedDigest}`;
}

/** Identifies the current source file. Null means that there is none. */
async function identifyRecording(track: {
    id: string;
    filePath: string | null;
    fileModified: Date;
}): Promise<Recording | null> {
    const absolutePath = track.filePath
        ? resolveMusicPath(track.filePath)
        : null;
    if (!absolutePath) return null;
    try {
        const { size, mtimeNs } = await readLocalSource(absolutePath);
        return {
            trackId: track.id,
            fileModified: track.fileModified,
            absolutePath,
            sourceDigest: digest([
                track.id,
                absolutePath,
                String(size),
                String(mtimeNs),
            ]),
        };
    } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
    }
}

const RECORDING_FIELDS = {
    id: true,
    filePath: true,
    fileModified: true,
} as const;

async function loadRecording(trackId: string): Promise<Recording | null> {
    const track = await prisma.track.findFirst({
        where: { id: trackId, ...TRACK_VISIBLE_WHERE, ...LOCAL_TRACK_WHERE },
        select: RECORDING_FIELDS,
    });
    return track ? identifyRecording(track) : null;
}

async function serveRecording(
    recording: Recording,
    quality: Quality,
): Promise<ServedRecording> {
    const { musicPath, transcodeCachePath, transcodeCacheMaxGb } = config.music;
    const service = new AudioStreamingService(
        musicPath,
        transcodeCachePath,
        transcodeCacheMaxGb,
    );
    try {
        const { filePath, mimeType } = await resolveServedFile(
            service,
            recording,
            quality,
        );
        const isOriginal = filePath === recording.absolutePath;
        return {
            filePath,
            mimeType,
            quality: isOriginal ? "original" : quality,
        };
    } finally {
        service.destroy();
    }
}

/** Runs a read on the served file. Null means that the file is gone. */
async function withServedFile<T>(
    recording: Recording,
    quality: Quality,
    read: (file: FileHandle, served: ServedRecording) => Promise<T>,
): Promise<T | null> {
    let file: FileHandle | undefined;
    try {
        const served = await serveRecording(recording, quality);
        file = await open(served.filePath, "r");
        return await read(file, served);
    } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
    } finally {
        await file?.close();
    }
}

/**
 * Describes the file for one quality and encodes it when needed. Returns null
 * unless the track is a visible recording that this server stores.
 */
export async function prepareDeviceFile(
    trackId: string,
    quality: Quality,
): Promise<DeviceFileDescription | null> {
    const recording = await loadRecording(trackId);
    if (!recording) return null;
    return withServedFile(recording, quality, async (file, served) => {
        const identity = await file.stat({ bigint: true });
        const byteLength = numericBytes(identity.size);
        if (byteLength === 0) return null;
        return {
            trackId,
            version: toVersion(recording, served, identity),
            byteLength,
            mimeType: served.mimeType,
            quality: served.quality,
            partSize: DEVICE_PART_BYTES,
            partCount: Math.ceil(byteLength / DEVICE_PART_BYTES),
        };
    });
}

/** Fills the buffer from one position. Returns the number of bytes read. */
async function readFully(
    file: FileHandle,
    buffer: Buffer,
    position: number,
): Promise<number> {
    let filled = 0;
    while (filled < buffer.length) {
        const { bytesRead } = await file.read(
            buffer,
            filled,
            buffer.length - filled,
            position + filled,
        );
        if (bytesRead === 0) break;
        filled += bytesRead;
    }
    return filled;
}

async function readVersionedPart(
    file: FileHandle,
    index: number,
    isCurrent: (identity: FileIdentity) => boolean,
): Promise<DevicePartResult> {
    const before = await file.stat({ bigint: true });
    if (!isCurrent(before)) return { status: "changed" };
    const byteLength = numericBytes(before.size);
    const start = index * DEVICE_PART_BYTES;
    if (start >= byteLength) return { status: "outOfRange" };
    const bytes = Buffer.alloc(Math.min(DEVICE_PART_BYTES, byteLength - start));
    const filled = await readFully(file, bytes, start);
    const isComplete = filled === bytes.length;
    // A write during the read would mix two versions in one part.
    if (!isComplete || !isCurrent(await file.stat({ bigint: true }))) {
        return { status: "changed" };
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { status: "ok", bytes, sha256 };
}

/** Reads exactly one part of the version that the device started to save. */
export async function readDevicePart(request: {
    trackId: string;
    quality: Quality;
    version: string;
    index: number;
}): Promise<DevicePartResult> {
    const { trackId, quality, version, index } = request;
    const recording = await loadRecording(trackId);
    if (!recording) return { status: "missing" };
    // Compare the source first, so that a stale request starts no encode.
    if (!version.startsWith(`${recording.sourceDigest}-`)) {
        return { status: "changed" };
    }
    const part = await withServedFile(recording, quality, (file, served) =>
        readVersionedPart(
            file,
            index,
            (identity) => toVersion(recording, served, identity) === version,
        ),
    );
    // The cached encode was evicted between its lookup and the read.
    return part ?? { status: "changed" };
}

/**
 * Compares saved files with the library. It reads no audio and starts no
 * encode, so a large device library stays cheap to check.
 */
export async function reconcileSavedFiles(
    saved: ReadonlyArray<{ trackId: string; version: string }>,
): Promise<SavedFileStatus[]> {
    const tracks = await prisma.track.findMany({
        where: {
            id: { in: [...new Set(saved.map((file) => file.trackId))] },
            ...TRACK_VISIBLE_WHERE,
            ...LOCAL_TRACK_WHERE,
        },
        select: RECORDING_FIELDS,
    });
    const digests = new Map<string, string>();
    for (let at = 0; at < tracks.length; at += RECONCILE_CONCURRENCY) {
        const batch = tracks.slice(at, at + RECONCILE_CONCURRENCY);
        for (const found of await Promise.all(batch.map(identifyRecording))) {
            if (found) digests.set(found.trackId, found.sourceDigest);
        }
    }
    return saved.map(({ trackId, version }) => {
        const sourceDigest = digests.get(trackId);
        if (!sourceDigest) return "removed";
        return version.startsWith(`${sourceDigest}-`) ? "ok" : "changed";
    });
}
