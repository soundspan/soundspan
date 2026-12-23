import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
    whileNoTransfer,
    whileNoUpdate,
} from "../../lib/deviceLibrary/updateLock";

type Options = { mode?: string; ifAvailable?: boolean };

/** Shared and exclusive holders of one lock, as every tab sees them. */
function installLocks(t: TestContext) {
    let shared = 0;
    let isExclusive = false;
    let waiting: (() => void)[] = [];
    const release = () => {
        const resumed = waiting;
        waiting = [];
        resumed.forEach((resume) => resume());
    };
    const request = async (
        _name: string,
        { mode, ifAvailable }: Options,
        work: (lock: object | null) => Promise<unknown>,
    ) => {
        const isFree = () =>
            !isExclusive && (mode === "shared" || shared === 0);
        if (!isFree() && ifAvailable) return work(null);
        while (!isFree()) {
            await new Promise<void>((resume) => waiting.push(resume));
        }
        if (mode === "shared") shared += 1;
        else isExclusive = true;
        try {
            return await work({});
        } finally {
            if (mode === "shared") shared -= 1;
            else isExclusive = false;
            release();
        }
    };
    t.mock.getter(globalThis, "navigator", () => ({ locks: { request } }));
}

const { signal } = new AbortController();

test("an update waits for transfers in every tab", async (t) => {
    installLocks(t);
    const tabs = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const transfers = tabs.map((tab) =>
        whileNoUpdate(signal, () => tab.promise),
    );
    const activate = t.mock.fn(async () => {});
    tabs[0].resolve();
    await transfers[0];
    assert.equal(await whileNoTransfer(activate), false);
    tabs[1].resolve();
    await transfers[1];
    assert.equal(await whileNoTransfer(activate), true);
    assert.equal(activate.mock.callCount(), 1);
});

test("a transfer waits until the new worker took over", async (t) => {
    installLocks(t);
    const takeover = Promise.withResolvers<void>();
    const activation = whileNoTransfer(() => takeover.promise);
    const transfer = t.mock.fn(async () => {});
    const started = whileNoUpdate(signal, transfer);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(transfer.mock.callCount(), 0);
    takeover.resolve();
    assert.equal(await activation, true);
    await started;
    assert.equal(transfer.mock.callCount(), 1);
});

test("without Web Locks the caller decides for its own tab", async (t) => {
    t.mock.getter(globalThis, "navigator", () => ({}));
    assert.equal(
        whileNoTransfer(async () => {}),
        null,
    );
    const transfer = t.mock.fn(async () => {});
    await whileNoUpdate(signal, transfer);
    assert.equal(transfer.mock.callCount(), 1);
});
