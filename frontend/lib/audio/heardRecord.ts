import type { PlaybackStorageKeys } from "@/lib/playbackStorage";
import {
    readMigratingStorageItem,
    writeMigratingStorageItem,
} from "@/lib/storage-migration";

/** Identify a queue by its ordered entries without storing it a second time. */
export function fingerprintQueue(queue: readonly { id: string }[]): string {
    // Two independent 32-bit FNV-style hashes make an accidental match negligible.
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (const char of JSON.stringify(queue.map(({ id }) => id))) {
        const code = char.codePointAt(0) ?? 0;
        first = Math.imul(first ^ code, 0x01000193);
        second = Math.imul(second ^ code, 0x5bd1e995);
    }
    return [queue.length, first >>> 0, second >>> 0].join(":");
}

/**
 * Save when a queue was last heard, bound to that queue. Tabs share this
 * storage, so another tab can replace the stored queue at any moment.
 */
export function saveHeardAt(
    keys: PlaybackStorageKeys,
    fingerprint: string,
    heardAtMs: number,
): void {
    writeMigratingStorageItem(
        keys.LAST_HEARD,
        JSON.stringify({ queue: fingerprint, heardAtMs }),
    );
}

/** Read the time only when it belongs to the given queue. */
export function readHeardAt(
    keys: PlaybackStorageKeys,
    fingerprint: string,
): number | null {
    const raw = readMigratingStorageItem(keys.LAST_HEARD);
    if (!raw) return null;
    try {
        const { queue, heardAtMs } = JSON.parse(raw) ?? {};
        return queue === fingerprint && Number.isSafeInteger(heardAtMs)
            ? heardAtMs
            : null;
    } catch {
        return null;
    }
}
