import {
    assertFits,
    assertFreeSpace,
    canResume,
    isFileChanged,
    isStillPreparing,
    isTransient,
    missingParts,
    partLength,
    TransferError,
} from "./transferPolicy";
import type { DeviceStorage } from "./storage";
import type {
    DeviceFileDescription,
    DeviceQuality,
    DeviceTransfer,
    SavedFile,
} from "./types";

/** Bytes of one part with the digest that the server computed. */
export interface DevicePart {
    bytes: ArrayBuffer;
    sha256: string | null;
}

/** Server calls of a transfer. */
export interface DeviceTransferApi {
    prepare(
        trackId: string,
        quality: DeviceQuality,
        signal: AbortSignal,
    ): Promise<DeviceFileDescription>;
    fetchPart(
        file: DeviceFileDescription,
        index: number,
        signal: AbortSignal,
    ): Promise<DevicePart>;
    fetchArtwork(coverId: string, signal: AbortSignal): Promise<Blob>;
}

export interface TransferDependencies {
    api: DeviceTransferApi;
    storage: DeviceStorage;
    /** Returns a lowercase hexadecimal SHA-256 digest. */
    digest(bytes: ArrayBuffer): Promise<string>;
    createId(): string;
    now(): number;
    wait(delayMs: number, signal: AbortSignal): Promise<void>;
    /** Read before each file, because other tabs also use the space. */
    readLimits(): Promise<{
        usedBytes: number;
        budgetBytes: number;
        freeBytes: number | null;
    }>;
    onProgress(receivedBytes: number, totalBytes: number): void;
    onArtworkFailure(): void;
}

const RETRY_DELAYS_MS = [1_000, 4_000, 15_000];
/** An encode of a long recording outlasts many proxy timeouts. */
const MAX_PREPARE_CALLS = 30;
const PREPARE_DELAY_MS = 1_000;
const MAX_VERSION_CHANGES = 2;
/** Other sites and tabs can use up the space during a long transfer. */
const PARTS_BETWEEN_SPACE_CHECKS = 8;

async function withRetries<T>(
    call: () => Promise<T>,
    { wait }: TransferDependencies,
    signal: AbortSignal,
): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        signal.throwIfAborted();
        try {
            return await call();
        } catch (error) {
            signal.throwIfAborted();
            const delayMs = RETRY_DELAYS_MS[attempt];
            if (delayMs === undefined || !isTransient(error)) throw error;
            await wait(delayMs, signal);
        }
    }
}

async function prepareFile(
    { trackId, quality }: DeviceTransfer,
    { api, wait }: TransferDependencies,
    signal: AbortSignal,
): Promise<DeviceFileDescription> {
    let failures = 0;
    for (let call = 1; ; call += 1) {
        try {
            return await api.prepare(trackId, quality, signal);
        } catch (error) {
            signal.throwIfAborted();
            if (isStillPreparing(error)) {
                if (call >= MAX_PREPARE_CALLS) throw error;
                await wait(PREPARE_DELAY_MS, signal);
                continue;
            }
            const delayMs = RETRY_DELAYS_MS[failures];
            if (delayMs === undefined || !isTransient(error)) throw error;
            failures += 1;
            await wait(delayMs, signal);
        }
    }
}

/** Keeps parts of the same version. Any other version starts over. */
async function adoptVersion(
    transfer: DeviceTransfer,
    file: DeviceFileDescription,
    { storage, createId }: TransferDependencies,
): Promise<DeviceTransfer> {
    if (canResume(transfer, file)) return transfer;
    const next = {
        ...transfer,
        file,
        fileId: transfer.file ? createId() : transfer.fileId,
    };
    await storage.updateTransfer(next);
    return next;
}

async function fetchVerifiedPart(
    file: DeviceFileDescription,
    index: number,
    dependencies: TransferDependencies,
    signal: AbortSignal,
): Promise<ArrayBuffer> {
    const { api, digest } = dependencies;
    const readOnce = async () => {
        const { bytes, sha256 } = await withRetries(
            () => api.fetchPart(file, index, signal),
            dependencies,
            signal,
        );
        const isIntact =
            bytes.byteLength === partLength(file, index) &&
            (await digest(bytes)) === sha256;
        return isIntact ? bytes : null;
    };
    const bytes = (await readOnce()) ?? (await readOnce());
    if (!bytes) throw new TransferError("corrupt");
    return bytes;
}

const sumParts = (file: DeviceFileDescription, parts: readonly number[]) =>
    parts.reduce((sum, index) => sum + partLength(file, index), 0);

async function receiveParts(
    transfer: DeviceTransfer,
    file: DeviceFileDescription,
    missing: readonly number[],
    dependencies: TransferDependencies,
    signal: AbortSignal,
): Promise<void> {
    const { storage, onProgress, readLimits } = dependencies;
    let received = file.byteLength - sumParts(file, missing);
    onProgress(received, file.byteLength);
    for (const [position, index] of missing.entries()) {
        if (position > 0 && position % PARTS_BETWEEN_SPACE_CHECKS === 0) {
            const { freeBytes } = await readLimits();
            assertFreeSpace(file.byteLength - received, freeBytes);
        }
        const bytes = await fetchVerifiedPart(
            file,
            index,
            dependencies,
            signal,
        );
        signal.throwIfAborted();
        await storage.putPart(transfer, index, bytes);
        received += bytes.byteLength;
        onProgress(received, file.byteLength);
    }
}

/** Artwork is optional, so its failure never fails the music. */
async function saveArtwork(
    { scope, track }: DeviceTransfer,
    { api, storage, onArtworkFailure }: TransferDependencies,
    signal: AbortSignal,
): Promise<void> {
    const coverId = track.album.coverArt;
    if (!coverId) return;
    try {
        if (await storage.hasArtwork(scope, coverId)) return;
        const image = await api.fetchArtwork(coverId, signal);
        await storage.putArtwork(scope, coverId, image);
    } catch {
        signal.throwIfAborted();
        onArtworkFailure();
    }
}

function toSavedFile(
    { scope, trackId, fileId, track, albumOrder }: DeviceTransfer,
    {
        quality,
        version,
        byteLength,
        mimeType,
        partCount,
    }: DeviceFileDescription,
    savedAt: number,
): SavedFile {
    return {
        scope,
        trackId,
        quality,
        fileId,
        version,
        byteLength,
        mimeType,
        partCount,
        savedAt,
        track,
        albumOrder,
        libraryStatus: "ok",
        isMissing: false,
    };
}

async function transferVersion(
    current: DeviceTransfer,
    dependencies: TransferDependencies,
    signal: AbortSignal,
): Promise<void> {
    const { storage, now, readLimits } = dependencies;
    const file = await prepareFile(current, dependencies, signal);
    // Parts of another version are useless. They must not take up the space
    // that the check needs.
    const transfer = await adoptVersion(current, file, dependencies);
    const missing = missingParts(
        file,
        await storage.listParts(transfer.fileId),
    );
    assertFits(file, sumParts(file, missing), await readLimits());
    await receiveParts(transfer, file, missing, dependencies, signal);
    await saveArtwork(transfer, dependencies, signal);
    signal.throwIfAborted();
    const outcome = await storage.commitFile(
        toSavedFile(transfer, file, now()),
        transfer,
    );
    if (outcome === "incomplete") throw new TransferError("corrupt");
}

/**
 * Saves one track. Each verified part is stored at once, so a repeated call
 * continues where the last one stopped. The file becomes playable only in the
 * transaction that checks all parts.
 */
export async function transferTrack(
    transfer: DeviceTransfer,
    dependencies: TransferDependencies,
    signal: AbortSignal,
): Promise<void> {
    let current = transfer;
    for (let change = 0; ; change += 1) {
        try {
            return await transferVersion(current, dependencies, signal);
        } catch (error) {
            if (!isFileChanged(error)) throw error;
            if (change >= MAX_VERSION_CHANGES) {
                throw new TransferError("unavailable", error);
            }
            const rows = await dependencies.storage.listTransfers(
                transfer.scope,
            );
            current =
                rows.find(
                    (row) =>
                        row.trackId === transfer.trackId &&
                        row.quality === transfer.quality,
                ) ?? current;
        }
    }
}
