import { isAbandoned } from "./scope";
import {
    DeviceStorageFullError,
    TransferRemovedError,
    type DeviceStorage,
} from "./storage";
import type {
    DeviceFileKey,
    DeviceProfile,
    DeviceTransfer,
    QueuedPlay,
    SavedFile,
} from "./types";

/**
 * IndexedDB implementation of the device library storage. It holds no policy
 * beyond keys and transactions. The browser journey proves it, because unit
 * tests have no IndexedDB.
 */

const DATABASE_NAME = "soundspan-device-library";
const DATABASE_VERSION = 1;
const STORES = [
    "profiles",
    "files",
    "transfers",
    "parts",
    "artwork",
    "plays",
] as const;
type StoreName = (typeof STORES)[number];

interface PartRow {
    fileId: string;
    index: number;
    byteLength: number;
    bytes: Blob;
}

interface ArtworkRow {
    scope: string;
    coverId: string;
    image: Blob;
}

const fileKey = ({ scope, trackId, quality }: DeviceFileKey) => [
    scope,
    trackId,
    quality,
];
// Arrays sort after numbers, so the bounds enclose every part index.
/** All qualities of one track. */
const copiesOf = (scope: string, trackId: string) =>
    IDBKeyRange.bound([scope, trackId], [scope, trackId, []]);
const partsOf = (fileId: string) => IDBKeyRange.bound([fileId], [fileId, []]);

function createStores(database: IDBDatabase): void {
    const scoped = (name: StoreName, field: string) =>
        database
            .createObjectStore(name, {
                keyPath: ["scope", ...field.split(",")],
            })
            .createIndex("scope", "scope");
    database.createObjectStore("profiles", { keyPath: "scope" });
    scoped("files", "trackId,quality");
    scoped("transfers", "trackId,quality");
    scoped("artwork", "coverId");
    scoped("plays", "playId");
    database.createObjectStore("parts", { keyPath: ["fileId", "index"] });
}

function openDatabase(onLost: () => void): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        request.onupgradeneeded = () => createStores(request.result);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const database = request.result;
            database.onclose = onLost;
            // A newer version of the app must be able to upgrade the database.
            database.onversionchange = () => {
                database.close();
                onLost();
            };
            resolve(database);
        };
    });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function completion(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
    });
}

function toStorageError(error: unknown): unknown {
    const isFull =
        error instanceof DOMException && error.name === "QuotaExceededError";
    return isFull ? new DeviceStorageFullError(error) : error;
}

function byScope<T>(
    transaction: IDBTransaction,
    store: StoreName,
    scope: string,
): Promise<T[]> {
    return result(transaction.objectStore(store).index("scope").getAll(scope));
}

async function deleteScopeRecords(
    transaction: IDBTransaction,
    scope: string,
): Promise<void> {
    const owned = [
        ...(await byScope<SavedFile>(transaction, "files", scope)),
        ...(await byScope<DeviceTransfer>(transaction, "transfers", scope)),
    ];
    for (const { fileId } of owned) {
        transaction.objectStore("parts").delete(partsOf(fileId));
    }
    for (const name of ["files", "transfers", "artwork", "plays"] as const) {
        const store = transaction.objectStore(name);
        const keys = await result(store.index("scope").getAllKeys(scope));
        for (const key of keys) store.delete(key);
    }
    transaction.objectStore("profiles").delete(scope);
}

async function deleteOrphans(transaction: IDBTransaction): Promise<void> {
    const parts = transaction.objectStore("parts");
    const artwork = transaction.objectStore("artwork");
    const owners: Array<SavedFile | DeviceTransfer> = [
        ...(await result(transaction.objectStore("files").getAll())),
        ...(await result(transaction.objectStore("transfers").getAll())),
    ];
    const usedFiles = new Set(owners.map((owner) => owner.fileId));
    const usedCovers = new Set(
        owners.map(({ scope, track }) =>
            JSON.stringify([scope, track.album.coverArt]),
        ),
    );
    const partKeys = (await result(parts.getAllKeys())) as [string, number][];
    for (const fileId of new Set(partKeys.map(([id]) => id))) {
        if (!usedFiles.has(fileId)) parts.delete(partsOf(fileId));
    }
    for (const key of await result(artwork.getAllKeys())) {
        if (!usedCovers.has(JSON.stringify(key))) artwork.delete(key);
    }
}

/** Finds the live row of a transfer, or fails when it was removed. */
async function requireTransfer(
    transaction: IDBTransaction,
    transfer: DeviceTransfer,
): Promise<DeviceTransfer> {
    const row: DeviceTransfer | undefined = await result(
        transaction.objectStore("transfers").get(fileKey(transfer)),
    );
    if (!row) throw new TransferRemovedError();
    return row;
}

/** Opens the database on first use and again after the browser closed it. */
function createConnection() {
    let database: Promise<IDBDatabase> | null = null;
    const connect = () => {
        database ??= openDatabase(() => (database = null)).catch((error) => {
            database = null;
            throw error;
        });
        return database;
    };
    return async function run<T>(
        stores: readonly StoreName[],
        mode: IDBTransactionMode,
        work: (transaction: IDBTransaction) => Promise<T>,
    ): Promise<T> {
        const transaction = (await connect()).transaction(stores, mode);
        const completed = completion(transaction);
        // Failures are read below. This only marks them as handled.
        completed.catch(() => undefined);
        try {
            const value = await work(transaction);
            await completed;
            return value;
        } catch (error) {
            // The rejection below carries the cause of the abort.
            const aborted = completed.catch((reason) => reason);
            try {
                transaction.abort();
            } catch {
                // The transaction already ended.
            }
            throw toStorageError((await aborted) ?? error);
        }
    };
}

type Run = ReturnType<typeof createConnection>;

/** Deletes the rows of one track in a store, together with their parts. */
async function deleteCopies(
    transaction: IDBTransaction,
    name: "files" | "transfers",
    scope: string,
    trackId: string,
): Promise<void> {
    const store = transaction.objectStore(name);
    const range = copiesOf(scope, trackId);
    const rows: { fileId: string }[] = await result(store.getAll(range));
    for (const { fileId } of rows) {
        transaction.objectStore("parts").delete(partsOf(fileId));
    }
    store.delete(range);
}

function fileMethods(run: Run) {
    return {
        listFiles: (scope: string) =>
            run(["files", "parts"], "readonly", async (transaction) => {
                const files = await byScope<SavedFile>(
                    transaction,
                    "files",
                    scope,
                );
                const parts = transaction.objectStore("parts");
                const counts = await Promise.all(
                    files.map((file) =>
                        result(parts.count(partsOf(file.fileId))),
                    ),
                );
                return files.map((file, at) => ({
                    ...file,
                    isMissing: file.isMissing || counts[at] !== file.partCount,
                }));
            }),
        hasAnyFile: () =>
            run(["files"], "readonly", async (transaction) => {
                const count = await result(
                    transaction.objectStore("files").count(),
                );
                return count > 0;
            }),
        updateFile: (file: SavedFile) =>
            run(["files"], "readwrite", async (transaction) => {
                const store = transaction.objectStore("files");
                const row: SavedFile | undefined = await result(
                    store.get(fileKey(file)),
                );
                if (row?.fileId === file.fileId) store.put(file);
            }),
        deleteTracks: (scope: string, trackIds: readonly string[]) =>
            run(
                ["files", "transfers", "parts"],
                "readwrite",
                async (transaction) => {
                    for (const trackId of trackIds) {
                        await deleteCopies(
                            transaction,
                            "files",
                            scope,
                            trackId,
                        );
                        await deleteCopies(
                            transaction,
                            "transfers",
                            scope,
                            trackId,
                        );
                    }
                },
            ),
        readFile: (file: SavedFile) =>
            run(["parts"], "readonly", async (transaction) => {
                const rows: PartRow[] = await result(
                    transaction
                        .objectStore("parts")
                        .getAll(partsOf(file.fileId)),
                );
                if (rows.length !== file.partCount) return null;
                const joined = new Blob(
                    rows.map((row) => row.bytes),
                    { type: file.mimeType },
                );
                return joined.size === file.byteLength ? joined : null;
            }),
    };
}

async function commitFile(
    transaction: IDBTransaction,
    file: SavedFile,
    transfer: DeviceTransfer,
) {
    const row = await requireTransfer(transaction, transfer);
    if (row.fileId !== file.fileId) return "cancelled" as const;
    const parts = transaction.objectStore("parts");
    const rows: PartRow[] = await result(parts.getAll(partsOf(file.fileId)));
    const byteLength = rows.reduce((sum, part) => sum + part.byteLength, 0);
    if (rows.length !== file.partCount || byteLength !== file.byteLength) {
        return "incomplete" as const;
    }
    // The new file has its own id, so its parts are not among the deleted.
    await deleteCopies(transaction, "files", file.scope, file.trackId);
    transaction.objectStore("files").put(file);
    transaction.objectStore("transfers").delete(fileKey(transfer));
    return "saved" as const;
}

function transferMethods(run: Run) {
    return {
        listTransfers: (scope: string) =>
            run(["transfers"], "readonly", (transaction) =>
                byScope<DeviceTransfer>(transaction, "transfers", scope),
            ),
        addTransfers: (transfers: readonly DeviceTransfer[]) =>
            run(["transfers"], "readwrite", async (transaction) => {
                const store = transaction.objectStore("transfers");
                for (const transfer of transfers) {
                    const existing = await result(
                        store.getKey(fileKey(transfer)),
                    );
                    if (existing === undefined) store.put(transfer);
                }
            }),
        updateTransfer: (transfer: DeviceTransfer) =>
            run(["transfers", "parts"], "readwrite", async (transaction) => {
                const row = await requireTransfer(transaction, transfer);
                if (row.fileId !== transfer.fileId) {
                    transaction
                        .objectStore("parts")
                        .delete(partsOf(row.fileId));
                }
                transaction.objectStore("transfers").put(transfer);
            }),
        deleteTransfers: (keys: readonly DeviceFileKey[]) =>
            run(["transfers", "parts"], "readwrite", async (transaction) => {
                const store = transaction.objectStore("transfers");
                for (const key of keys) {
                    const row: DeviceTransfer | undefined = await result(
                        store.get(fileKey(key)),
                    );
                    if (!row) continue;
                    transaction
                        .objectStore("parts")
                        .delete(partsOf(row.fileId));
                    store.delete(fileKey(key));
                }
            }),
        putPart: (transfer: DeviceTransfer, index: number, data: ArrayBuffer) =>
            run(["transfers", "parts"], "readwrite", async (transaction) => {
                const row = await requireTransfer(transaction, transfer);
                if (row.fileId !== transfer.fileId) {
                    throw new TransferRemovedError();
                }
                const part: PartRow = {
                    fileId: transfer.fileId,
                    index,
                    byteLength: data.byteLength,
                    bytes: new Blob([data]),
                };
                transaction.objectStore("parts").put(part);
            }),
        listParts: (fileId: string) =>
            run(["parts"], "readonly", async (transaction) => {
                const keys = await result(
                    transaction
                        .objectStore("parts")
                        .getAllKeys(partsOf(fileId)),
                );
                return (keys as [string, number][]).map(([, index]) => index);
            }),
        commitFile: (file: SavedFile, transfer: DeviceTransfer) =>
            run(["transfers", "parts", "files"], "readwrite", (transaction) =>
                commitFile(transaction, file, transfer),
            ),
    };
}

function playMethods(run: Run) {
    const playKey = (play: QueuedPlay) => [play.scope, play.playId];
    return {
        listPlays: (scope: string) =>
            run(["plays"], "readonly", async (transaction) => {
                const plays = await byScope<QueuedPlay>(
                    transaction,
                    "plays",
                    scope,
                );
                return plays.sort((a, b) => a.playedAt - b.playedAt);
            }),
        putPlay: (play: QueuedPlay, profileId: string) =>
            run(["profiles", "plays"], "readwrite", async (transaction) => {
                const profile: DeviceProfile | undefined = await result(
                    transaction.objectStore("profiles").get(play.scope),
                );
                if (profile?.profileId !== profileId) return false;
                transaction.objectStore("plays").put(play);
                return true;
            }),
        completePlay: (scope: string, playId: string) =>
            run(["plays"], "readwrite", async (transaction) => {
                const store = transaction.objectStore("plays");
                const play: QueuedPlay | undefined = await result(
                    store.get([scope, playId]),
                );
                if (!play) return false;
                store.put({ ...play, completed: true });
                return true;
            }),
        settlePlay: (play: QueuedPlay) =>
            run(["plays"], "readwrite", async (transaction) => {
                const store = transaction.objectStore("plays");
                const row: QueuedPlay | undefined = await result(
                    store.get(playKey(play)),
                );
                if (row && row.completed !== play.completed) return false;
                store.delete(playKey(play));
                return true;
            }),
        deletePlays: (plays: readonly QueuedPlay[]) =>
            run(["plays"], "readwrite", async (transaction) => {
                const store = transaction.objectStore("plays");
                for (const play of plays) store.delete(playKey(play));
            }),
    };
}

function artworkMethods(run: Run) {
    return {
        hasArtwork: (scope: string, coverId: string) =>
            run(["artwork"], "readonly", async (transaction) => {
                const store = transaction.objectStore("artwork");
                const key = await result(store.getKey([scope, coverId]));
                return key !== undefined;
            }),
        putArtwork: (scope: string, coverId: string, image: Blob) =>
            run(["artwork"], "readwrite", async (transaction) => {
                transaction
                    .objectStore("artwork")
                    .put({ scope, coverId, image });
            }),
        listArtwork: (scope: string) =>
            run(["artwork"], "readonly", async (transaction) => {
                const rows = await byScope<ArtworkRow>(
                    transaction,
                    "artwork",
                    scope,
                );
                return new Map(rows.map((row) => [row.coverId, row.image]));
            }),
    };
}

/** Creates the storage. The database opens on the first call. */
export function createIndexedDbStorage(): DeviceStorage {
    const run = createConnection();
    return {
        ...fileMethods(run),
        ...transferMethods(run),
        ...playMethods(run),
        ...artworkMethods(run),
        readProfile: (scope) =>
            run(["profiles"], "readonly", async (transaction) => {
                const profile: DeviceProfile | undefined = await result(
                    transaction.objectStore("profiles").get(scope),
                );
                return profile ?? null;
            }),
        writeProfile: (profile) =>
            run(["profiles"], "readwrite", async (transaction) => {
                transaction.objectStore("profiles").put(profile);
            }),
        deleteScope: (scope) =>
            run(STORES, "readwrite", (transaction) =>
                deleteScopeRecords(transaction, scope),
            ),
        sweep: (now) =>
            run(STORES, "readwrite", async (transaction) => {
                const profiles: DeviceProfile[] = await result(
                    transaction.objectStore("profiles").getAll(),
                );
                for (const profile of profiles) {
                    if (isAbandoned(profile, now)) {
                        await deleteScopeRecords(transaction, profile.scope);
                    }
                }
                await deleteOrphans(transaction);
            }),
    };
}
