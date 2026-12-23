import type { Track } from "../../lib/audio-state-context";
import {
    TransferRemovedError,
    type DeviceStorage,
} from "../../lib/deviceLibrary/storage";
import type {
    DeviceFileDescription,
    DeviceFileKey,
    DeviceProfile,
    DeviceTransfer,
    QueuedPlay,
    SavedFile,
} from "../../lib/deviceLibrary/types";

export const SCOPE = "scope-a";
export const PART_SIZE = 4;

const keyOf = ({ scope, trackId, quality }: DeviceFileKey) =>
    [scope, trackId, quality].join("|");

export function makeTrack(id: string, fields: Partial<Track> = {}): Track {
    return {
        id,
        title: `Track ${id}`,
        artist: { name: "Artist" },
        album: { id: "album", title: "Album", coverArt: "cover" },
        duration: 100,
        filePath: `${id}.mp3`,
        ...fields,
    };
}

export function makeFile(fields: Partial<SavedFile> = {}): SavedFile {
    const trackId = fields.trackId ?? "one";
    return {
        scope: SCOPE,
        trackId,
        quality: "high",
        fileId: `file-${trackId}`,
        version: "v1",
        byteLength: 10,
        mimeType: "audio/mpeg",
        partCount: 3,
        savedAt: 1,
        track: makeTrack(trackId),
        libraryStatus: "ok",
        isMissing: false,
        ...fields,
    };
}

export function makeTransfer(
    fields: Partial<DeviceTransfer> = {},
): DeviceTransfer {
    const trackId = fields.trackId ?? "one";
    return {
        scope: SCOPE,
        trackId,
        quality: "high",
        fileId: `transfer-${trackId}`,
        track: makeTrack(trackId),
        addedAt: 1,
        failure: null,
        file: null,
        ...fields,
    };
}

export function makeDescription(
    fields: Partial<DeviceFileDescription> = {},
): DeviceFileDescription {
    const byteLength = fields.byteLength ?? 10;
    return {
        trackId: "one",
        version: "v1",
        byteLength,
        mimeType: "audio/mpeg",
        quality: "high",
        partSize: PART_SIZE,
        partCount: Math.ceil(byteLength / PART_SIZE),
        ...fields,
    };
}

export function makeProfile(
    fields: Partial<DeviceProfile> = {},
): DeviceProfile {
    return {
        scope: SCOPE,
        profileId: "profile",
        user: { id: "a", username: "a", role: "user" },
        checkedAt: 0,
        rejectedAt: null,
        budgetBytes: 1_000_000_000,
        quality: "high",
        ...fields,
    };
}

/** Keeps the storage contract in memory. The browser journey proves IndexedDB. */
export class MemoryDeviceStorage implements DeviceStorage {
    readonly profiles = new Map<string, DeviceProfile>();
    readonly files = new Map<string, SavedFile>();
    readonly transfers = new Map<string, DeviceTransfer>();
    readonly parts = new Map<string, Map<number, ArrayBuffer>>();
    readonly artwork = new Map<string, Blob>();
    readonly plays = new Map<string, QueuedPlay>();

    seed({
        files = [],
        transfers = [],
    }: {
        files?: SavedFile[];
        transfers?: DeviceTransfer[];
    }): this {
        for (const file of files) this.files.set(keyOf(file), file);
        for (const row of transfers) this.transfers.set(keyOf(row), row);
        return this;
    }

    private scoped<T extends { scope: string }>(
        rows: Map<string, T>,
        scope: string,
    ): T[] {
        return [...rows.values()].filter((row) => row.scope === scope);
    }

    private requireTransfer(transfer: DeviceTransfer): DeviceTransfer {
        const row = this.transfers.get(keyOf(transfer));
        if (!row) throw new TransferRemovedError();
        return row;
    }

    readProfile = async (scope: string) => this.profiles.get(scope) ?? null;
    writeProfile = async (profile: DeviceProfile) => {
        this.profiles.set(profile.scope, profile);
    };

    listFiles = async (scope: string) => this.scoped(this.files, scope);
    hasAnyFile = async () => this.files.size > 0;
    updateFile = async (file: SavedFile) => {
        this.files.set(keyOf(file), file);
    };
    private deleteCopies(
        rows: Map<string, SavedFile> | Map<string, DeviceTransfer>,
        scope: string,
        trackId: string,
    ) {
        for (const [key, row] of rows) {
            if (row.scope !== scope || row.trackId !== trackId) continue;
            this.parts.delete(row.fileId);
            rows.delete(key);
        }
    }
    deleteTracks = async (scope: string, trackIds: readonly string[]) => {
        for (const trackId of trackIds) {
            this.deleteCopies(this.files, scope, trackId);
            this.deleteCopies(this.transfers, scope, trackId);
        }
    };
    readFile = async (file: SavedFile): Promise<Blob | null> => {
        const parts = this.parts.get(file.fileId);
        if (parts?.size !== file.partCount) return null;
        return new Blob([...parts.values()], { type: file.mimeType });
    };

    listTransfers = async (scope: string) => this.scoped(this.transfers, scope);
    addTransfers = async (transfers: readonly DeviceTransfer[]) => {
        for (const row of transfers) {
            if (!this.transfers.has(keyOf(row))) {
                this.transfers.set(keyOf(row), row);
            }
        }
    };
    updateTransfer = async (transfer: DeviceTransfer) => {
        const row = this.requireTransfer(transfer);
        if (row.fileId !== transfer.fileId) this.parts.delete(row.fileId);
        this.transfers.set(keyOf(transfer), transfer);
    };
    deleteTransfers = async (keys: readonly DeviceFileKey[]) => {
        for (const key of keys) {
            const row = this.transfers.get(keyOf(key));
            if (row) this.parts.delete(row.fileId);
            this.transfers.delete(keyOf(key));
        }
    };
    putPart = async (
        transfer: DeviceTransfer,
        index: number,
        bytes: ArrayBuffer,
    ): Promise<void> => {
        this.requireTransfer(transfer);
        const parts = this.parts.get(transfer.fileId) ?? new Map();
        this.parts.set(transfer.fileId, parts.set(index, bytes));
    };
    listParts = async (fileId: string) => [
        ...(this.parts.get(fileId)?.keys() ?? []),
    ];
    commitFile = async (file: SavedFile, transfer: DeviceTransfer) => {
        const row = this.requireTransfer(transfer);
        if (row.fileId !== file.fileId) return "cancelled" as const;
        if (this.parts.get(file.fileId)?.size !== file.partCount) {
            return "incomplete" as const;
        }
        this.deleteCopies(this.files, file.scope, file.trackId);
        this.files.set(keyOf(file), file);
        this.transfers.delete(keyOf(transfer));
        return "saved" as const;
    };

    hasArtwork = async (scope: string, coverId: string) =>
        this.artwork.has(`${scope}|${coverId}`);
    putArtwork = async (scope: string, coverId: string, image: Blob) => {
        this.artwork.set(`${scope}|${coverId}`, image);
    };
    listArtwork = async () => new Map<string, Blob>();

    listPlays = async (scope: string) =>
        this.scoped(this.plays, scope).sort((a, b) => a.playedAt - b.playedAt);
    putPlay = async (play: QueuedPlay, profileId: string) => {
        const profile = this.profiles.get(play.scope);
        if (profile?.profileId !== profileId) return false;
        this.plays.set(play.playId, play);
        return true;
    };
    completePlay = async (scope: string, playId: string) => {
        const play = this.plays.get(playId);
        if (!play || play.scope !== scope) return false;
        this.plays.set(playId, { ...play, completed: true });
        return true;
    };
    settlePlay = async (play: QueuedPlay) => {
        const row = this.plays.get(play.playId);
        if (row && row.completed !== play.completed) return false;
        this.plays.delete(play.playId);
        return true;
    };
    deletePlays = async (plays: readonly QueuedPlay[]) => {
        for (const play of plays) this.plays.delete(play.playId);
    };

    deleteScope = async (scope: string) => {
        for (const rows of [this.files, this.transfers, this.plays]) {
            for (const [key, row] of rows) {
                if (row.scope === scope) rows.delete(key);
            }
        }
        this.profiles.delete(scope);
    };
    sweep = async () => undefined;
}
