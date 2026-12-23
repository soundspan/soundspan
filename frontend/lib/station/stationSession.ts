/** The stored session of a personal station. One per listener and browser. */
import type { MigratingStorageKey } from "@/lib/storage-migration";
import {
    readMigratingStorageItem,
    removeMigratingStorageItem,
    writeMigratingStorageItem,
} from "@/lib/storage-migration";
import type { QueueItem } from "@/lib/queue-item";
import { isStationItem } from "./stationQueue";

/** A running station. */
export interface StationSession {
    /** Tag of every song that this station adds. */
    stationId: string;
    /** Grows with each tuning change. Replies to older versions are ignored. */
    tuningVersion: number;
    /** The upcoming station songs still follow the previous tuning. */
    replacePending: boolean;
}

/** Start a session with an id that no earlier station used. */
export function createStationSession(): StationSession {
    const random = Math.random().toString(36).slice(2);
    return {
        // `crypto.randomUUID` is missing on plain HTTP, which home servers use.
        stationId: `${Date.now().toString(36)}-${random}`,
        tuningVersion: 0,
        replacePending: false,
    };
}

/** Whether the queue still holds a song of this station. */
export const hasStationItems = (
    queue: readonly QueueItem[],
    { stationId }: StationSession,
): boolean => queue.some((item) => isStationItem(item, stationId));

function parseSession(raw: string | null): StationSession | null {
    if (!raw) return null;
    try {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object") return null;
        const { stationId, tuningVersion, replacePending } = value as Partial<
            Record<keyof StationSession, unknown>
        >;
        if (typeof stationId !== "string" || !stationId) return null;
        return {
            stationId,
            tuningVersion:
                typeof tuningVersion === "number" ? tuningVersion : 0,
            replacePending: replacePending === true,
        };
    } catch {
        return null;
    }
}

/** Continue a stored session when the restored queue still belongs to it. */
export function readStationSession(
    key: MigratingStorageKey | null,
    queue: readonly QueueItem[],
): StationSession | null {
    const session = parseSession(readMigratingStorageItem(key));
    return session && hasStationItems(queue, session) ? session : null;
}

/** Store the session, or remove it when the station ended. */
export function writeStationSession(
    key: MigratingStorageKey | null,
    session: StationSession | null,
): void {
    if (session) writeMigratingStorageItem(key, JSON.stringify(session));
    else removeMigratingStorageItem(key);
}
