/** The stored session of a personal station. One per listener and browser. */
import type { MigratingStorageKey } from "@/lib/storage-migration";
import {
    readMigratingStorageItem,
    removeMigratingStorageItem,
    writeMigratingStorageItem,
} from "@/lib/storage-migration";
import type { StationBatch } from "@/lib/api/station";
import type { Track } from "@/lib/audio-state-context";
import type { QueueItem } from "@/lib/queue-item";
import {
    dropRemoteStationSongs,
    isRemoteSong,
    isStationItem,
    rememberHeard,
    trimPlayedSongs,
    type HeardSong,
    type QueuePosition,
} from "./stationQueue";

/** A running station. */
export interface StationSession {
    /** Tag of every song that this station adds. */
    stationId: string;
    /** Grows with each tuning change. Replies to older versions are ignored. */
    tuningVersion: number;
    /** The upcoming station songs still follow the previous tuning. */
    replacePending: boolean;
    /** Played songs that already left the queue, oldest first. */
    heard: HeardSong[];
    /** A source change removed every station song. The next ones are loading. */
    isEmptied: boolean;
    /**
     * The station plays the library only. Its remote songs leave the queue as
     * soon as they are not playing. Follows the setting the server applied.
     */
    isLocalOnly: boolean;
}

/** Start a session with an id that no earlier station used. */
export function createStationSession(): StationSession {
    const random = Math.random().toString(36).slice(2);
    return {
        // `crypto.randomUUID` is missing on plain HTTP, which home servers use.
        stationId: `${Date.now().toString(36)}-${random}`,
        tuningVersion: 0,
        replacePending: false,
        heard: [],
        isEmptied: false,
        isLocalOnly: false,
    };
}

/** Follow the source setting of a batch. It can change on another device. */
export const followSources = (
    session: StationSession,
    { sources }: StationBatch,
): StationSession =>
    sources === null
        ? session
        : { ...session, isLocalOnly: sources === "LIBRARY" };

/** Songs of a batch that this session would keep in the queue. */
export const keepableTracks = (
    { isLocalOnly }: StationSession,
    { tracks }: StationBatch,
): Track[] =>
    isLocalOnly ? tracks.filter((track) => !isRemoteSong(track)) : tracks;

/** Whether the queue still belongs to this station. */
export const ownsQueue = (
    queue: readonly QueueItem[],
    { stationId, isEmptied }: StationSession,
): boolean =>
    (isEmptied && queue.length > 0) ||
    queue.some((item) => isStationItem(item, stationId));

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;

function isHeardSong(value: unknown): value is HeardSong {
    if (!isRecord(value) || typeof value.artist !== "string") return false;
    const { ref } = value;
    if (ref === null) return true;
    return (
        isRecord(ref) &&
        typeof ref.id === "string" &&
        (ref.source === "library" ||
            ref.source === "tidal" ||
            ref.source === "youtube")
    );
}

function parseSession(raw: string | null): StationSession | null {
    if (!raw) return null;
    try {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object") return null;
        const {
            stationId,
            tuningVersion,
            replacePending,
            heard,
            isEmptied,
            isLocalOnly,
        } = value as Partial<Record<keyof StationSession, unknown>>;
        if (typeof stationId !== "string" || !stationId) return null;
        return {
            stationId,
            tuningVersion:
                typeof tuningVersion === "number" ? tuningVersion : 0,
            replacePending: replacePending === true,
            heard: Array.isArray(heard) ? heard.filter(isHeardSong) : [],
            isEmptied: isEmptied === true,
            isLocalOnly: isLocalOnly === true,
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
    return session && ownsQueue(queue, session) ? session : null;
}

/** Store the session, or remove it when the station ended. */
export function writeStationSession(
    key: MigratingStorageKey | null,
    session: StationSession | null,
): void {
    if (session) writeMigratingStorageItem(key, JSON.stringify(session));
    else removeMigratingStorageItem(key);
}

/**
 * Remove the songs that the session no longer needs in the queue. Returns null
 * when nothing changes.
 */
export function tidyStationQueue(
    position: QueuePosition,
    session: StationSession,
): { position: QueuePosition; session: StationSession } | null {
    const { stationId, isLocalOnly } = session;
    const local = isLocalOnly
        ? dropRemoteStationSongs(position, stationId)
        : { position, heard: [] };
    const trimmed = trimPlayedSongs(local.position, stationId);
    if (trimmed.position === position) return null;
    const left = [...local.heard, ...trimmed.heard];
    return {
        position: trimmed.position,
        session: {
            ...session,
            heard: rememberHeard(session.heard, left),
            isEmptied: !trimmed.position.queue.some((item) =>
                isStationItem(item, stationId),
            ),
        },
    };
}
