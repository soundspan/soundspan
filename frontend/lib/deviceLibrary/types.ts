import type { Track } from "@/lib/audio-state-context";
import type { AddToPlaylistRef } from "@/lib/trackRef";

/** Audio quality that a device can store. */
export type DeviceQuality = "original" | "high" | "medium" | "low";

/** Identity and layout of a file, as the server describes it. */
export interface DeviceFileDescription {
    trackId: string;
    version: string;
    byteLength: number;
    mimeType: string;
    quality: DeviceQuality;
    partSize: number;
    partCount: number;
}

/** State of a saved file compared with the library at the last check. */
export type LibraryStatus = "ok" | "changed" | "removed";

/** Why a transfer stopped. The page turns it into a message. */
export type TransferFailureReason =
    | "budget"
    | "space"
    | "network"
    | "unavailable"
    | "corrupt"
    | "storage"
    | "session";

/** Unique key of a saved file or a transfer. */
export interface DeviceFileKey {
    scope: string;
    trackId: string;
    quality: DeviceQuality;
}

/** A complete, verified file. Only these rows can be played. */
export interface SavedFile extends DeviceFileKey {
    /** Names the stored parts. A new copy of the track gets a new id. */
    fileId: string;
    version: string;
    byteLength: number;
    mimeType: string;
    partCount: number;
    savedAt: number;
    track: Track;
    /** Disc and track order in the album, when the album page saved it. */
    albumOrder?: number;
    libraryStatus: LibraryStatus;
    /** True when the browser no longer holds every part. */
    isMissing: boolean;
}

/** Unfinished work. The quality is the requested one until the file is saved. */
export interface DeviceTransfer extends DeviceFileKey {
    fileId: string;
    track: Track;
    albumOrder?: number;
    addedAt: number;
    /** Null while the transfer waits or runs. */
    failure: TransferFailureReason | null;
    /** The version that the stored parts belong to. */
    file: DeviceFileDescription | null;
}

/** Preferences and access facts of one account on this device. */
export interface DeviceProfile {
    scope: string;
    /** Changes when the account's data was deleted and created again. */
    profileId: string;
    user: {
        id: string;
        username: string;
        displayName?: string | null;
        role: string;
    };
    /** Last time the server confirmed this account. */
    checkedAt: number;
    /** Set when the server rejected the session. A confirmation clears it. */
    rejectedAt: number | null;
    budgetBytes: number;
    quality: DeviceQuality;
}

/** A play that waits for the server. */
export interface QueuedPlay {
    scope: string;
    playId: string;
    playedAt: number;
    completed: boolean;
    track: AddToPlaylistRef;
}
