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
    let time = 0;
    const dependencies: DeviceLibraryDependencies = {
        storage,
        api: {
            prepare: async (trackId) => {
                prepared.push(trackId);
                return makeDescription({ trackId, byteLength: 4 });
            },
            fetchPart: async () => ({ bytes, sha256: "ok" }),
        },
        fetchArtwork: async () => new Blob(["cover"]),
        canFetchArtwork: async () => true,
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
        onArtworkFailure: () => {},
        onFailure: () => {},
        ...overrides,
    };
    const library = new DeviceLibrary(dependencies);
    await library.open(SCOPE);
    return { library, storage, prepared, dependencies };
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
    const { library, prepared } = await setUp();
    const album = [makeTrack("one"), makeTrack("two")];
    const outcome = await library.save(album);
    assert.deepEqual(outcome, { status: "queued", count: 2 });
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["one", "two"]);
    assert.deepEqual(prepared, ["one", "two"]);
    assert.deepEqual(await library.save(album), { status: "nothingToSave" });
});

test("a request waits for a library that is still opening", async (t) => {
    const { library } = await setUp();
    library.close();
    const waits: string[] = [];
    const wait = library.whenOpen().then(() => waits.push("open"));
    await nextTurn();
    assert.deepEqual(waits, []);
    assert.deepEqual(await library.save([makeTrack("one")]), {
        status: "closed",
    });
    await library.open(SCOPE);
    await wait;
    assert.deepEqual(await library.save([makeTrack("one")]), {
        status: "queued",
        count: 1,
    });
    await settled(library);

    // A failure and a browser that never answers end the wait too.
    library.close();
    const failed = library.whenOpen();
    library.markFailed();
    await failed;
    library.close();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const late = library.whenOpen(5_000);
    t.mock.timers.tick(5_000);
    await late;
});

/** Lets background work that no transfer waits for finish. */
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("music is saved without its cover until the worker is safe", async () => {
    let isSafe = false;
    const answer = Promise.withResolvers<void>();
    const fetched: string[] = [];
    const { library, storage } = await setUp({
        canFetchArtwork: async () => {
            await answer.promise;
            return isSafe;
        },
        fetchArtwork: async (coverId) => {
            fetched.push(coverId);
            return new Blob(["cover"]);
        },
    });
    await library.save([makeTrack("one"), makeTrack("two")]);
    // The worker has not answered yet, and both tracks are complete.
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["one", "two"]);
    answer.resolve();
    await nextTurn();
    assert.deepEqual(fetched, []);

    isSafe = true;
    library.fillArtwork();
    await nextTurn();
    assert.deepEqual(fetched, ["cover"]);
    assert.equal(await storage.hasArtwork(SCOPE, "cover"), true);
    assert.equal(library.getState().artworkVersion, 1);
    library.fillArtwork();
    await nextTurn();
    assert.deepEqual(fetched, ["cover"]);
});

test("a cover that arrives after the account closed is not stored", async () => {
    const cover = Promise.withResolvers<Blob>();
    const failures: string[] = [];
    const { library, storage } = await setUp({
        fetchArtwork: () => cover.promise,
        onArtworkFailure: () => failures.push("failure"),
    });
    storage.seed({ files: [makeFile()] });
    await library.refresh();
    library.fillArtwork();
    await nextTurn();
    library.close();
    await storage.deleteScope(SCOPE);
    cover.resolve(new Blob(["cover"]));
    await nextTurn();
    assert.equal(storage.artwork.size, 0);
    assert.deepEqual(failures, []);
});

test("a replacement is judged by its real size, not by an estimate", async () => {
    // The estimate for an original is far above the free budget.
    const track = makeTrack("one", { duration: 240 });
    const old = makeFile({
        track,
        quality: "original",
        byteLength: 4,
        isMissing: true,
    });
    const { library, storage, dependencies } = await setUp();
    let byteLength = 9;
    dependencies.api.prepare = async () =>
        makeDescription({ byteLength, quality: "original" });
    dependencies.api.fetchPart = async (file, index) => ({
        bytes: new ArrayBuffer(
            Math.min(4, file.byteLength - index * file.partSize),
        ),
        sha256: "ok",
    });
    storage.seed({
        files: [old, makeFile({ trackId: "kept", byteLength: 4 })],
    });
    await library.updateSettings({ budgetBytes: 12 });
    await library.refresh();
    const save = () => library.save([track], { quality: "original" });
    assert.equal((await save()).status, "queued");
    await settled(library);
    assert.equal(library.getState().transfers[0].failure, "budget");

    byteLength = 8;
    await library.retry();
    await settled(library);
    assert.deepEqual(library.getState().transfers, []);
    // The estimate still guards tracks that are not on this device.
    const other = makeTrack("other", { duration: 240 });
    assert.equal((await library.save([other])).status, "overBudget");
});

test("a save replaces the earlier copy also when the quality changed", async () => {
    const track = makeTrack("one");
    const old = makeFile({
        track,
        fileId: "old",
        byteLength: 8,
        libraryStatus: "changed",
    });
    const { library, storage, dependencies } = await setUp();
    // The changed recording has fewer bits, so the server sends it unchanged.
    dependencies.api.prepare = async () =>
        makeDescription({ byteLength: 4, quality: "original" });
    storage.seed({ files: [old] });
    storage.parts.set("old", new Map([[0, new ArrayBuffer(8)]]));
    await library.updateSettings({ budgetBytes: 8 });
    await library.refresh();
    await library.save([track], { quality: "high" });
    await settled(library);
    const { files } = library.getState();
    assert.deepEqual(
        files.map((file) => file.quality),
        ["original"],
    );
    assert.equal(storage.parts.has("old"), false);
});

test("removing tracks ends their transfers and deletes partial data", async () => {
    const started = Promise.withResolvers<void>();
    const { library, storage, dependencies } = await setUp();
    dependencies.api.prepare = async (trackId) =>
        makeDescription({ trackId, byteLength: 8 });
    dependencies.api.fetchPart = (file, index, signal) => {
        if (index === 0) return Promise.resolve({ bytes, sha256: "ok" });
        started.resolve();
        return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
        );
    };
    storage.seed({ files: [makeFile({ trackId: "done" })] });
    await library.refresh();
    await library.save([makeTrack("one"), makeTrack("two")]);
    await started.promise;
    assert.equal(storage.parts.size, 1);
    await library.remove(["done", "one", "two"]);
    await settled(library);
    assert.deepEqual(library.getState().files, []);
    assert.deepEqual(library.getState().transfers, []);
    assert.equal(storage.parts.size, 0);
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

test("a resumed transfer needs free space only for its missing parts", async () => {
    const file = makeDescription({ byteLength: 10 });
    const space = { usageBytes: 0, quotaBytes: 4 };
    const { library, storage, dependencies } = await setUp({
        readSpace: async () => space,
    });
    dependencies.api.prepare = async () => file;
    const requested: number[] = [];
    dependencies.api.fetchPart = async (_file, index) => {
        requested.push(index);
        return { bytes: new ArrayBuffer(index === 2 ? 2 : 4), sha256: "ok" };
    };
    const transfer = makeTransfer({ failure: "network", file });
    storage.seed({ transfers: [transfer] });
    await storage.putPart(transfer, 0, new ArrayBuffer(4));
    await library.refresh();

    await library.retry();
    await settled(library);
    assert.equal(library.getState().transfers[0].failure, "space");
    // The failed check keeps the part that was verified before.
    assert.deepEqual(await storage.listParts(transfer.fileId), [0]);

    space.quotaBytes = 7;
    await library.retry();
    await settled(library);
    assert.deepEqual(requested, [1, 2]);
    assert.deepEqual(ids(library.getState().files), ["one"]);
});

test("parts of an outdated version give their space to the new one", async () => {
    const file = makeDescription({ byteLength: 10 });
    const { library, storage, dependencies } = await setUp();
    const transfer = makeTransfer({
        failure: "space",
        file: { ...file, version: "outdated" },
    });
    storage.seed({ transfers: [transfer] });
    await storage.putPart(transfer, 0, new ArrayBuffer(4));
    dependencies.api.prepare = async () => file;
    dependencies.readSpace = async () => {
        const stale = await storage.listParts(transfer.fileId);
        return { usageBytes: stale.length * 4, quotaBytes: 12 };
    };
    dependencies.api.fetchPart = async (_file, index) => ({
        bytes: new ArrayBuffer(index === 2 ? 2 : 4),
        sha256: "ok",
    });
    await library.refresh();
    await library.retry();
    await settled(library);
    assert.deepEqual(ids(library.getState().files), ["one"]);
});

test("the budget counts the whole file, also when parts are stored", async () => {
    const file = makeDescription({ byteLength: 10 });
    const { library, storage, dependencies } = await setUp();
    dependencies.api.prepare = async () => file;
    const transfer = makeTransfer({ failure: "network", file });
    storage.seed({ transfers: [transfer] });
    await storage.putPart(transfer, 0, new ArrayBuffer(4));
    await library.updateSettings({ budgetBytes: 9 });
    await library.refresh();
    await library.retry();
    await settled(library);
    assert.equal(library.getState().transfers[0].failure, "budget");
    assert.deepEqual(await storage.listParts(transfer.fileId), [0]);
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
