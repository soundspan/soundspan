import assert from "node:assert/strict";
import test from "node:test";
import {
    canSaveTrack,
    selectTracksToSave,
    toFailureReason,
} from "../../lib/deviceLibrary/transferPolicy";
import {
    transferTrack,
    type TransferDependencies,
} from "../../lib/deviceLibrary/transferRunner";
import { DeviceStorageFullError } from "../../lib/deviceLibrary/storage";
import {
    makeDescription,
    makeFile,
    makeTrack,
    makeTransfer,
    MemoryDeviceStorage,
    PART_SIZE,
    SCOPE,
} from "../fixtures/deviceLibrary";

const audio = Uint8Array.from({ length: 10 }, (_, at) => at);
const digest = async (bytes: ArrayBuffer) => new Uint8Array(bytes).join(",");
const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { status });

function setUp(overrides: Partial<TransferDependencies["api"]> = {}) {
    const transfer = makeTransfer();
    const storage = new MemoryDeviceStorage().seed({ transfers: [transfer] });
    const requested: number[] = [];
    const waits: number[] = [];
    const limits = {
        usedBytes: 0,
        budgetBytes: 1_000,
        freeBytes: 1_000 as number | null,
    };
    let ids = 0;
    const dependencies: TransferDependencies = {
        storage,
        api: {
            prepare: async () => makeDescription(),
            fetchPart: async (_file, index) => {
                requested.push(index);
                const start = index * PART_SIZE;
                const bytes = audio.slice(start, start + PART_SIZE).buffer;
                return { bytes, sha256: await digest(bytes) };
            },
            fetchArtwork: async () => new Blob(["cover"]),
            ...overrides,
        },
        digest,
        createId: () => `new-${++ids}`,
        now: () => 42,
        wait: async (delayMs) => void waits.push(delayMs),
        readLimits: async () => limits,
        onProgress: () => {},
        onArtworkFailure: () => {},
    };
    const controller = new AbortController();
    const run = () => transferTrack(transfer, dependencies, controller.signal);
    return { storage, requested, waits, limits, controller, dependencies, run };
}

const saved = (storage: MemoryDeviceStorage) => storage.listFiles(SCOPE);

test("a verified transfer becomes one playable file", async () => {
    const { storage, requested, run } = setUp();
    await run();
    const [file] = await saved(storage);
    assert.deepEqual(requested, [0, 1, 2]);
    assert.equal(file.byteLength, 10);
    assert.equal(file.savedAt, 42);
    const blob = await storage.readFile(file);
    assert.deepEqual(new Uint8Array(await blob!.arrayBuffer()), audio);
    assert.equal(storage.transfers.size, 0);
    assert.equal(await storage.hasArtwork(SCOPE, "cover"), true);
});

test("a stopped transfer continues with the missing parts only", async () => {
    let isBroken = true;
    const context = setUp();
    const { fetchPart } = context.dependencies.api;
    context.dependencies.api.fetchPart = async (file, index, signal) => {
        if (index === 1 && isBroken) throw httpError(503);
        return fetchPart(file, index, signal);
    };
    await assert.rejects(context.run(), { status: 503 });
    assert.deepEqual(await saved(context.storage), []);
    assert.deepEqual(context.waits, [1_000, 4_000, 15_000]);

    isBroken = false;
    const [transfer] = await context.storage.listTransfers(SCOPE);
    context.requested.length = 0;
    await transferTrack(
        transfer,
        context.dependencies,
        new AbortController().signal,
    );
    assert.deepEqual(context.requested, [1, 2]);
    assert.equal((await saved(context.storage)).length, 1);
});

test("a changed file starts over and never mixes versions", async () => {
    let version = "v1";
    const context = setUp({
        prepare: async () => makeDescription({ version }),
    });
    const { fetchPart } = context.dependencies.api;
    context.dependencies.api.fetchPart = async (file, index, signal) => {
        if (index === 1 && file.version === "v1") {
            version = "v2";
            throw httpError(409);
        }
        return fetchPart(file, index, signal);
    };
    await context.run();
    const [file] = await saved(context.storage);
    assert.equal(file.version, "v2");
    assert.deepEqual(context.requested, [0, 0, 1, 2]);
    assert.deepEqual([...context.storage.parts.keys()], [file.fileId]);
});

test("a part that fails verification twice is never stored", async () => {
    const context = setUp({
        fetchPart: async () => ({
            bytes: new ArrayBuffer(PART_SIZE),
            sha256: "other",
        }),
    });
    await assert.rejects(context.run(), { reason: "corrupt" });
    assert.equal(context.storage.parts.size, 0);
    assert.deepEqual(await saved(context.storage), []);
});

test("a short part fails even when its digest matches", async () => {
    const bytes = new ArrayBuffer(1);
    const context = setUp({
        fetchPart: async () => ({ bytes, sha256: await digest(bytes) }),
    });
    await assert.rejects(context.run(), { reason: "corrupt" });
});

test("budget and free space stop a transfer before it starts", async () => {
    const context = setUp();
    context.limits.budgetBytes = 9;
    await assert.rejects(context.run(), { reason: "budget" });
    context.limits.budgetBytes = 100;
    context.limits.freeBytes = 10;
    await assert.rejects(context.run(), { reason: "space" });
    assert.deepEqual(context.requested, []);
    context.limits.freeBytes = null;
    await context.run();
});

test("cancelling stops the transfer without a playable file", async () => {
    const context = setUp();
    const { fetchPart } = context.dependencies.api;
    context.dependencies.api.fetchPart = async (file, index, signal) => {
        if (index === 1) context.controller.abort();
        return fetchPart(file, index, signal);
    };
    await assert.rejects(context.run(), { name: "AbortError" });
    assert.deepEqual(await saved(context.storage), []);
});

test("a long encode is awaited through repeated proxy timeouts", async () => {
    let calls = 0;
    const context = setUp({
        prepare: async () => {
            calls += 1;
            if (calls < 6) throw httpError(504);
            return makeDescription();
        },
    });
    await context.run();
    assert.equal(calls, 6);
});

test("missing artwork does not fail the music", async () => {
    const context = setUp({
        fetchArtwork: async () => {
            throw httpError(404);
        },
    });
    await context.run();
    assert.equal((await saved(context.storage)).length, 1);
});

test("failures map to reasons that a listener can act on", () => {
    const cases = [
        [httpError(401), "session"],
        [httpError(404), "unavailable"],
        [httpError(502), "network"],
        [new TypeError("Failed to fetch"), "network"],
        [new DeviceStorageFullError(null), "space"],
        [new Error("IndexedDB failed"), "storage"],
    ] as const;
    for (const [error, reason] of cases) {
        assert.equal(toFailureReason(error), reason);
    }
});

test("only local tracks without a current copy are selected", () => {
    const local = makeTrack("new");
    const peer = makeTrack("peer", { streamSource: "peer" });
    const tidal = makeTrack("t", { streamSource: "tidal", tidalTrackId: 7 });
    assert.equal(canSaveTrack(local), true);
    assert.equal(canSaveTrack(peer), false);
    assert.equal(canSaveTrack(tidal), false);
    const selected = selectTracksToSave(
        [
            local,
            local,
            peer,
            tidal,
            ...["saved", "stale", "lost", "waiting"].map((id) => makeTrack(id)),
        ],
        [
            makeFile({ trackId: "saved" }),
            makeFile({ trackId: "stale", libraryStatus: "changed" }),
            makeFile({ trackId: "lost", isMissing: true }),
        ],
        [makeTransfer({ trackId: "waiting" })],
    );
    assert.deepEqual(
        selected.map((track) => track.id),
        ["new", "stale", "lost"],
    );
});
