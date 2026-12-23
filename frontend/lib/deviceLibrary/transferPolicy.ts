import type { Track } from "@/lib/audio-state-context";
import { isRemoteTrack } from "@/lib/trackRef";
import { DeviceStorageFullError } from "./storage";
import type {
    DeviceFileDescription,
    DeviceQuality,
    DeviceTransfer,
    SavedFile,
    TransferFailureReason,
} from "./types";

const GIB = 1024 * 1024 * 1024;
export const DEFAULT_BUDGET_BYTES = 5 * GIB;
/** Free space that must remain, because browsers report it in rough steps. */
const SPACE_MARGIN = 1.05;
/** Average for 16-bit FLAC. The server names the exact size later. */
const ORIGINAL_KBPS = 900;
/** Bitrate of each encoder preset of the server. */
export const QUALITY_KBPS: Record<
    Exclude<DeviceQuality, "original">,
    number
> = {
    high: 320,
    medium: 192,
    low: 128,
};

/** A failure that the listener can understand and act on. */
export class TransferError extends Error {
    constructor(
        readonly reason: TransferFailureReason,
        cause?: unknown,
    ) {
        super(`Transfer stopped: ${reason}`, { cause });
        this.name = "TransferError";
    }
}

/** Only recordings that the user's own server stores can be saved. */
export function canSaveTrack(track: Track): boolean {
    const isPeerTrack =
        Boolean(track.peer) ||
        track.source === "federated" ||
        track.streamSource === "peer";
    return Boolean(track.id) && !isPeerTrack && !isRemoteTrack(track);
}

/** Estimates the size of a track before the server prepares it. */
export function estimateBytes(track: Track, quality: DeviceQuality): number {
    const kbps = quality === "original" ? ORIGINAL_KBPS : QUALITY_KBPS[quality];
    return Math.ceil((Math.max(0, track.duration || 0) * kbps * 1000) / 8);
}

/** Adds up the space that saved files use. */
export function sumBytes(files: readonly { byteLength: number }[]): number {
    return files.reduce((sum, file) => sum + file.byteLength, 0);
}

/** Files of other tracks. A finished save replaces every copy of its track. */
export function withoutTrack(
    files: readonly SavedFile[],
    trackId: string,
): SavedFile[] {
    return files.filter((file) => file.trackId !== trackId);
}

/**
 * Estimated bytes that these tracks add. A track with an earlier copy adds
 * nothing here: its size is only known after the server prepared the file, and
 * the exact check happens then.
 */
export function estimateAddedBytes(
    saves: readonly {
        track: Track;
        quality: DeviceQuality;
        file: DeviceFileDescription | null;
    }[],
    files: readonly SavedFile[],
): number {
    const known = new Set(files.map((file) => file.trackId));
    return saves
        .filter(({ track }) => !known.has(track.id))
        .reduce(
            (sum, { file, track, quality }) =>
                sum + (file?.byteLength ?? estimateBytes(track, quality)),
            0,
        );
}

function statusOf(error: unknown): number | null {
    return error instanceof Error &&
        "status" in error &&
        typeof error.status === "number"
        ? error.status
        : null;
}

/** True for a failure that can pass without a change by the listener. */
export function isTransient(error: unknown): boolean {
    if (error instanceof TransferError) return false;
    if (error instanceof DeviceStorageFullError) return false;
    const status = statusOf(error);
    if (status === null) return error instanceof TypeError;
    return status === 408 || status === 429 || status >= 500;
}

/** True when the server still encodes and the same call can join the work. */
export function isStillPreparing(error: unknown): boolean {
    const status = statusOf(error);
    return status === 408 || status === 504;
}

/** True when the server replaced the file during the transfer. */
export function isFileChanged(error: unknown): boolean {
    return statusOf(error) === 409;
}

/** Turns any failure into the reason that the page shows. */
export function toFailureReason(error: unknown): TransferFailureReason {
    if (error instanceof TransferError) return error.reason;
    if (error instanceof DeviceStorageFullError) return "space";
    const status = statusOf(error);
    if (status === 401) return "session";
    if (status === 404) return "unavailable";
    return isTransient(error) ? "network" : "storage";
}

/** Failures of one track let the next one start. The others stop all. */
export function stopsQueue(reason: TransferFailureReason): boolean {
    return reason !== "unavailable" && reason !== "corrupt";
}

/** Rejects data that the browser has no room for. Null means unknown. */
export function assertFreeSpace(
    neededBytes: number,
    freeBytes: number | null,
): void {
    if (freeBytes !== null && neededBytes * SPACE_MARGIN > freeBytes) {
        throw new TransferError("space");
    }
}

/**
 * Rejects a file that does not fit. The whole file counts against the budget.
 * Only the bytes that are not stored yet need free space.
 */
export function assertFits(
    file: Pick<DeviceFileDescription, "byteLength">,
    missingBytes: number,
    limits: {
        usedBytes: number;
        budgetBytes: number;
        freeBytes: number | null;
    },
): void {
    if (limits.usedBytes + file.byteLength > limits.budgetBytes) {
        throw new TransferError("budget");
    }
    assertFreeSpace(missingBytes, limits.freeBytes);
}

/** Lists the parts that the device does not have yet, in order. */
export function missingParts(
    file: Pick<DeviceFileDescription, "partCount">,
    stored: readonly number[],
): number[] {
    const known = new Set(stored);
    return Array.from({ length: file.partCount }, (_, index) => index).filter(
        (index) => !known.has(index),
    );
}

/** Exact number of bytes that one part must have. */
export function partLength(
    file: Pick<DeviceFileDescription, "byteLength" | "partSize">,
    index: number,
): number {
    return Math.min(file.partSize, file.byteLength - index * file.partSize);
}

/** True when stored parts can continue with this description. */
export function canResume(
    transfer: Pick<DeviceTransfer, "file">,
    file: DeviceFileDescription,
): boolean {
    return (
        transfer.file?.version === file.version &&
        transfer.file.quality === file.quality &&
        transfer.file.partSize === file.partSize
    );
}

/** A copy that plays and still matches the library needs no transfer. */
function isCurrentCopy(file: SavedFile): boolean {
    return !file.isMissing && file.libraryStatus !== "changed";
}

/** Picks the tracks of a save request that need a transfer. */
export function selectTracksToSave(
    tracks: readonly Track[],
    files: readonly SavedFile[],
    transfers: readonly DeviceTransfer[],
): Track[] {
    const known = new Set([
        ...files.filter(isCurrentCopy).map((file) => file.trackId),
        ...transfers.map((transfer) => transfer.trackId),
    ]);
    const selected = new Map<string, Track>();
    for (const track of tracks) {
        if (canSaveTrack(track) && !known.has(track.id)) {
            selected.set(track.id, track);
        }
    }
    return [...selected.values()];
}
