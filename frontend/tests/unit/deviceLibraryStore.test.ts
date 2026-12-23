import assert from "node:assert/strict";
import test from "node:test";
import {
    DeviceLibrary,
    type DeviceLibraryDependencies,
} from "../../lib/deviceLibrary/library";
import { DeviceStorageFullError } from "../../lib/deviceLibrary/storage";
import {
    makeDescription,
    makeFile,
    makeProfile,
    makeTrack,
    makeTransfer,
    MemoryDeviceStorage,
    SCOPE,
} from "../fixtures/deviceLibrary";

const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { status });
const bytes = new ArrayBuffer(4);

async function setUp(overrides: Partial<DeviceLibraryDependencies> = {}) {
    const storage = new MemoryDeviceStorage();
    await storage.writeProfile(makeProfile());
    const prepared: string[] = [];
    const contents: boolean[] = [];
    let time = 0;
    const dependencies: DeviceLibraryDependencies = {
        storage,
        api: {
            prepare: async (trackId) => {
                prepared.push(trackId);
                return makeDescription({ trackId, byteLength: 4 });
            },
            fetchPart: async () => ({ bytes, sha256: "ok" }),
            fetchArtwork: async () => new Blob(["cover"]),
        },
        digest: async () => "ok",
        createId: () => `id-${++time}`,
        now: () => ++time,
        wait: async () => {},
        isServerUnreachable: () => false,
        withTransferLock: (_scope, _signal, work) => work(),
        readSpace: async () => ({ usageBytes: 0, quotaBytes: 1_000 }),
        isPersistent: async () => false,
        requestPersistence: async () => true,
        reconcile: async (files) => files.map(() => "ok"),
        announceChange: () => {},
        onContentChange: (hasFiles) => contents.push(hasFiles),
        onArtworkFailure: () => {},
        onFailure: () => {},
        ...overrides,
    };
    const library = new DeviceLibrary(dependencies);
    await library.open(SCOPE);
    return { library, storage, prepared, contents, dependencies };
}

/** Waits until no transfer runs or waits in this tab. */
async function settled(library: DeviceLibrary): Promise<void> {
    for (let turn = 0; turn < 200; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        const isWaiting = library
            .getState()
            .transfers.some(({ failure }) => failure === null);
        if (!library.isTransferring() && !isWaiting) return;
    }
    throw new Error("Transfers did not settle");
}

const ids = (rows: readonly { trackId: string }[]) =>
    rows.map((row) => row.trackId);

test("an album is saved one track at a time and only once", async () => {
    const { library, prepared, contents } = await setUp();
    const album = [makeTrack("one"), makeTrack("two")];
    const outcome = await library.save(album);
    assert.deepEqual(outcome, { status: "queued", count: 2 });
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["one", "two"]);
    assert.deepEqual(prepared, ["one", "two"]);
    assert.equal(contents.at(-1), true);
    assert.deepEqual(await library.save(album), { status: "nothingToSave" });
});

test("a save whose estimate exceeds the budget is blocked", async () => {
    const { library } = await setUp();
    await library.updateSettings({ budgetBytes: 1_000 });
    const outcome = await library.save([makeTrack("one")], {
        quality: "high",
    });
    assert.equal(outcome.status, "overBudget");
    assert.deepEqual(library.getState().transfers, []);
});

test("an unavailable track fails alone, a lost connection stops all", async () => {
    let isOnline = false;
    const { library, dependencies } = await setUp();
    const { prepare } = dependencies.api;
    dependencies.api.prepare = async (trackId, quality, signal) => {
        if (trackId === "gone") throw httpError(404);
        if (trackId === "two" && !isOnline) throw httpError(503);
        return prepare(trackId, quality, signal);
    };
    await library.save(
        ["gone", "one", "two", "three"].map((id) => makeTrack(id)),
    );
    for (let turn = 0; turn < 50; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    const failures = library
        .getState()
        .transfers.map(({ trackId, failure }) => [trackId, failure]);
    assert.deepEqual(failures, [
        ["gone", "unavailable"],
        ["two", "network"],
        ["three", null],
    ]);

    isOnline = true;
    await library.resume();
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["one", "two", "three"]);
    assert.deepEqual(ids(library.getState().transfers), ["gone"]);
});

test("a full device frees the partial data of the failed track", async () => {
    const { library, storage } = await setUp({
        readSpace: async () => ({ usageBytes: 999, quotaBytes: 1_000 }),
    });
    await library.save([makeTrack("one")]);
    await settled(library);
    const [transfer] = library.getState().transfers;
    assert.equal(transfer.failure, "space");
    assert.equal(transfer.file, null);
    assert.equal(storage.parts.size, 0);
});

test("a device too full to store the failure still shows it", async () => {
    let usageBytes = 999;
    const { library, storage } = await setUp({
        readSpace: async () => ({ usageBytes, quotaBytes: 1_000 }),
    });
    const { updateTransfer } = storage;
    storage.updateTransfer = async (transfer) => {
        if (usageBytes > 0) throw new DeviceStorageFullError(null);
        return updateTransfer(transfer);
    };
    await library.save([makeTrack("one"), makeTrack("two")]);
    for (let turn = 0; turn < 50; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    const failures = () =>
        library.getState().transfers.map(({ failure }) => failure);
    assert.deepEqual(failures(), ["space", null]);
    usageBytes = 0;
    await library.retry();
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["one", "two"]);
});

test("cancelling a running transfer removes it and starts the next", async () => {
    const started = Promise.withResolvers<void>();
    const { library, dependencies } = await setUp();
    const { fetchPart } = dependencies.api;
    dependencies.api.fetchPart = (file, index, signal) => {
        if (file.trackId !== "one") return fetchPart(file, index, signal);
        started.resolve();
        return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
        );
    };
    await library.save([makeTrack("one"), makeTrack("two")]);
    await started.promise;
    await library.cancel([library.getState().transfers[0]]);
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["two"]);
    assert.deepEqual(library.getState().transfers, []);
});

test("waiting transfers continue after a restart, but not offline", async () => {
    const { dependencies, storage } = await setUp();
    storage.seed({ transfers: [makeTransfer()] });
    let isOffline = true;
    const library = new DeviceLibrary({
        ...dependencies,
        isServerUnreachable: () => isOffline,
    });
    await library.open(SCOPE);
    await library.pump();
    assert.deepEqual(library.getState().files, []);
    isOffline = false;
    await library.pump();
    assert.deepEqual(ids(library.getState().files), ["one"]);
});

test("closing locks one account and opening another shows only its music", async () => {
    const { library, storage } = await setUp();
    storage.seed({
        files: [makeFile(), makeFile({ scope: "scope-b", trackId: "other" })],
    });
    await library.refresh();
    assert.deepEqual(ids(library.getState().files), ["one"]);
    library.close();
    assert.deepEqual(library.getState().files, []);
    assert.equal(storage.files.size, 2);
    await storage.writeProfile(makeProfile({ scope: "scope-b" }));
    await library.open("scope-b");
    assert.deepEqual(ids(library.getState().files), ["other"]);
});

test("reconciling marks changed and removed files and deletes nothing", async () => {
    const { library, storage } = await setUp({
        reconcile: async () => ["ok", "changed", "removed"],
    });
    storage.seed({
        files: ["one", "two", "three"].map((trackId, at) =>
            makeFile({ trackId, savedAt: at }),
        ),
    });
    await library.refresh();
    await library.reconcile();
    assert.deepEqual(
        library.getState().files.map((file) => file.libraryStatus),
        ["ok", "changed", "removed"],
    );
});
