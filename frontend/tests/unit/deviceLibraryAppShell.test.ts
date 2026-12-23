import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
    AppShellSync,
    requestShell,
    SILENCE_MS,
    type ShellAnswer,
} from "../../lib/deviceLibrary/appShell";
import { observeFileChanges } from "../../lib/deviceLibrary/observedStorage";
import { keepsArtworkPrivate } from "../../lib/deviceLibrary/workerRequest";
import {
    makeFile,
    makeProfile,
    makeTransfer,
    MemoryDeviceStorage,
    SCOPE,
} from "../fixtures/deviceLibrary";

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function setUp() {
    const device = { hasFiles: true, isReadable: true, announced: 0 };
    const requests: {
        keep: boolean;
        answer: (answer: ShellAnswer | null) => void;
    }[] = [];
    /** Ends the patience with a request that got no answer. */
    const silences: (() => void)[] = [];
    const retries: { work: () => void; delayMs: number }[] = [];
    const shell = new AppShellSync({
        hasFiles: async () => {
            if (!device.isReadable) throw new Error("Storage failed");
            return device.hasFiles;
        },
        request: (keep) =>
            new Promise((answer) => requests.push({ keep, answer })),
        schedule: (work, delayMs) => {
            if (delayMs === SILENCE_MS) {
                silences.push(work);
                return () => {};
            }
            const retry = { work, delayMs };
            retries.push(retry);
            return () => {
                if (retries.includes(retry))
                    retries.splice(retries.indexOf(retry), 1);
            };
        },
        announce: () => (device.announced += 1),
        onFailure: () => {},
    });
    const answer = async (at: number, ok: boolean, isReady = ok) => {
        requests[at].answer({ ok, isReady });
        await nextTurn();
    };
    const refresh = async (hasFiles: boolean) => {
        device.hasFiles = hasFiles;
        await shell.refresh();
    };
    const sent = () => requests.map((request) => request.keep);
    return {
        shell,
        device,
        requests,
        silences,
        retries,
        answer,
        refresh,
        sent,
    };
}

test("a request repeats until the worker confirms it", async () => {
    const { requests, retries, answer, refresh } = setUp();
    await refresh(true);
    await answer(0, false);
    assert.equal(retries.length, 1);
    const [first] = retries.splice(0);
    first.work();
    await answer(1, false);
    assert.equal(retries[0].delayMs > first.delayMs, true);
    retries.splice(0)[0].work();
    await answer(2, true);
    assert.equal(retries.length, 0);
    await refresh(true);
    assert.equal(requests.length, 3);
});

test("a new worker is asked again, also while an older one is silent", async () => {
    const { shell, requests, answer, refresh } = setUp();
    shell.resync();
    assert.equal(requests.length, 0);
    await refresh(true);
    shell.resync();
    assert.equal(requests.length, 2);
    await answer(1, true);
    shell.resync();
    assert.equal(requests.length, 3);
});

test("a return to the confirmed state still ends the opposite request", async () => {
    const { retries, answer, refresh, sent } = setUp();
    await refresh(false);
    await answer(0, true);
    await refresh(true);
    // The worker still builds the page when the last file goes.
    await refresh(false);
    assert.deepEqual(sent(), [false, true, false]);
    await answer(1, false);
    assert.equal(retries.length, 0);
    await answer(2, false);
    retries.splice(0)[0].work();
    assert.deepEqual(sent(), [false, true, false, false]);
});

test("another tab's request is followed by the state of the storage", async () => {
    const { shell, device, sent, refresh } = setUp();
    await refresh(true);
    assert.equal(device.announced, 1);
    // The other tab dropped the page just before this tab saved a file.
    await shell.followOtherTab();
    assert.deepEqual(sent(), [true, true]);
    assert.equal(device.announced, 1);
});

test("an unreadable storage leaves the page alone", async () => {
    const { device, sent, refresh } = setUp();
    device.isReadable = false;
    await refresh(false);
    assert.deepEqual(sent(), []);
});

test("the listener learns that the app cannot open offline yet", async () => {
    const { shell, silences, retries, requests, answer, refresh } = setUp();
    const seen: (boolean | null)[] = [];
    shell.subscribe(() => seen.push(shell.getReadiness()));
    await refresh(true);
    // No worker answers, for example because its registration failed.
    silences[0]();
    requests[0].answer(null);
    await nextTurn();
    retries.splice(0)[0].work();
    await answer(1, true);
    assert.deepEqual(seen, [false, true]);
    // An update that fails keeps the previous version.
    shell.resync();
    await answer(2, false, true);
    assert.equal(shell.getReadiness(), true);
    await refresh(false);
    assert.equal(shell.getReadiness(), null);
});

test("a worker that never becomes ready does not block the request", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.getter(globalThis, "navigator", () => ({
        serviceWorker: { ready: new Promise(() => {}) },
    }));
    const answer = requestShell(true);
    t.mock.timers.tick(10_000);
    assert.equal(await answer, null);
});

test("every way to add or delete files of any account is reported", async () => {
    const memory = new MemoryDeviceStorage();
    let reports = 0;
    const storage = observeFileChanges(memory, () => (reports += 1));
    memory.profiles.set(SCOPE, makeProfile());
    const transfer = makeTransfer();
    memory.seed({ transfers: [transfer] });
    await storage.putPart(transfer, 0, new ArrayBuffer(4));
    assert.equal(reports, 0);
    await storage.commitFile(
        makeFile({ fileId: transfer.fileId, partCount: 1 }),
        transfer,
    );
    assert.equal(reports, 1);
    assert.equal(await storage.hasAnyFile(), true);
    await storage.deleteTracks(SCOPE, ["one"]);
    await storage.sweep(0);
    await storage.deleteScope(SCOPE);
    assert.equal(reports, 4);
    assert.equal(await storage.hasAnyFile(), false);
});

function installController(
    t: TestContext,
    controller: { postMessage: (...args: unknown[]) => void } | null,
) {
    t.mock.getter(globalThis, "navigator", () => ({
        serviceWorker: { controller },
    }));
}

test("artwork waits for a worker that says it is safe", async (t) => {
    installController(t, null);
    assert.equal(await keepsArtworkPrivate(), true);
    installController(t, {
        postMessage: (_message, ports) =>
            (ports as MessagePort[])[0].postMessage({
                capabilities: ["private-artwork"],
            }),
    });
    assert.equal(await keepsArtworkPrivate(), true);
});

test("a worker that does not know the question counts as unsafe", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    installController(t, { postMessage: () => {} });
    const answer = keepsArtworkPrivate();
    t.mock.timers.tick(2_000);
    assert.equal(await answer, false);
});
