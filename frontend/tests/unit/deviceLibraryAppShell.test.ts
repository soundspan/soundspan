import assert from "node:assert/strict";
import test from "node:test";
import { AppShellSync } from "../../lib/deviceLibrary/appShell";

function setUp() {
    const requests: { keep: boolean; answer: (isDone: boolean) => void }[] = [];
    const retries: { work: () => void; delayMs: number }[] = [];
    const shell = new AppShellSync({
        request: (keep) =>
            new Promise((answer) => requests.push({ keep, answer })),
        schedule: (work, delayMs) => {
            const retry = { work, delayMs };
            retries.push(retry);
            return () => void retries.splice(retries.indexOf(retry), 1);
        },
    });
    const answer = async (at: number, isDone: boolean) => {
        requests[at].answer(isDone);
        await new Promise((resolve) => setImmediate(resolve));
    };
    return { shell, requests, retries, answer };
}

test("a request repeats until the worker confirms it", async () => {
    const { shell, requests, retries, answer } = setUp();
    shell.set(true);
    await answer(0, false);
    assert.equal(retries.length, 1);
    const [first] = retries.splice(0);
    first.work();
    await answer(1, false);
    assert.equal(retries[0].delayMs > first.delayMs, true);
    retries.splice(0)[0].work();
    await answer(2, true);
    assert.equal(retries.length, 0);
    shell.set(true);
    assert.equal(requests.length, 3);
});

test("a new worker is asked again, also while an older one is silent", async () => {
    const { shell, requests, answer } = setUp();
    shell.set(true);
    shell.resync();
    assert.equal(requests.length, 2);
    await answer(1, true);
    shell.resync();
    assert.equal(requests.length, 3);
});

test("a late answer does not confirm a changed request", async () => {
    const { shell, requests, retries, answer } = setUp();
    shell.set(true);
    shell.set(false);
    await answer(0, true);
    await answer(1, false);
    assert.equal(retries.length, 1);
    retries.splice(0)[0].work();
    assert.deepEqual(
        requests.map((request) => request.keep),
        [true, false, false],
    );
});
