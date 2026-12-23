import type {
    DeviceFileKey,
    DeviceProfile,
    DeviceTransfer,
    QueuedPlay,
    SavedFile,
} from "./types";

/** Result of making a transferred file playable. */
export type CommitResult = "saved" | "incomplete" | "cancelled";

/** The browser refused to store more data. */
export class DeviceStorageFullError extends Error {
    constructor(cause: unknown) {
        super("Device storage is full", { cause });
        this.name = "DeviceStorageFullError";
    }
}

/** The transfer was removed while it ran. */
export class TransferRemovedError extends Error {
    constructor() {
        super("Transfer was removed");
        this.name = "TransferRemovedError";
    }
}

/**
 * Storage of the device library. Every read names one scope, so no caller can
 * see another account's music, artwork or plays.
 */
export interface DeviceStorage {
    readProfile(scope: string): Promise<DeviceProfile | null>;
    writeProfile(profile: DeviceProfile): Promise<void>;

    listFiles(scope: string): Promise<SavedFile[]>;
    /** True when any account on this device has a saved file. */
    hasAnyFile(): Promise<boolean>;
    updateFile(file: SavedFile): Promise<void>;
    /**
     * Deletes everything of these tracks in one transaction: saved files,
     * unfinished transfers and all their parts. A transfer that finishes at the
     * same moment cannot bring a track back.
     */
    deleteTracks(scope: string, trackIds: readonly string[]): Promise<void>;
    /** Joins the parts of a file. Null when the browser lost one of them. */
    readFile(file: SavedFile): Promise<Blob | null>;

    listTransfers(scope: string): Promise<DeviceTransfer[]>;
    /** Adds transfers. A transfer with the same key stays as it is. */
    addTransfers(transfers: readonly DeviceTransfer[]): Promise<void>;
    /**
     * Updates a transfer that still exists and deletes parts of its previous
     * file id. Throws TransferRemovedError when it was removed.
     */
    updateTransfer(transfer: DeviceTransfer): Promise<void>;
    /** Deletes transfers with their parts. */
    deleteTransfers(keys: readonly DeviceFileKey[]): Promise<void>;
    /** Stores one verified part of a transfer that still exists. */
    putPart(
        transfer: DeviceTransfer,
        index: number,
        bytes: ArrayBuffer,
    ): Promise<void>;
    listParts(fileId: string): Promise<number[]>;
    /**
     * Checks every part, adds the file and ends the transfer in one
     * transaction. Every earlier copy of the track goes in the same
     * transaction, also one of another quality, so a track is saved once.
     */
    commitFile(
        file: SavedFile,
        transfer: DeviceTransfer,
    ): Promise<CommitResult>;

    hasArtwork(scope: string, coverId: string): Promise<boolean>;
    putArtwork(scope: string, coverId: string, image: Blob): Promise<void>;
    listArtwork(scope: string): Promise<Map<string, Blob>>;

    listPlays(scope: string): Promise<QueuedPlay[]>;
    /**
     * Keeps a play while the profile that owned it still exists. The check and
     * the write share one transaction, so a late play cannot bring back data
     * of a deleted account. False when it was not kept.
     */
    putPlay(play: QueuedPlay, profileId: string): Promise<boolean>;
    /** Marks a waiting play as finished. False when it does not wait. */
    completePlay(scope: string, playId: string): Promise<boolean>;
    /** Deletes a delivered play. False when it changed since it was read. */
    settlePlay(play: QueuedPlay): Promise<boolean>;
    deletePlays(plays: readonly QueuedPlay[]): Promise<void>;

    /** Deletes everything that one account stored. */
    deleteScope(scope: string): Promise<void>;
    /** Deletes abandoned accounts and records that nothing refers to. */
    sweep(now: number): Promise<void>;
}
