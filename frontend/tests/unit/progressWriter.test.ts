import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
    ProgressWriter,
    type ProgressSave,
} from "../../lib/audio/progressWriter";

const episode = { kind: "podcast", id: "show:one" } as const;

function save(
    currentTime: number,
    change: Partial<ProgressSave> = {},
): ProgressSave {
    return {
        ...episode,
        currentTime,
        duration: 1800,
        isFinished: false,
        ...change,
    };
}
const seek = (currentTime: number) => save(currentTime, { intent: "seek" });
const finished = save(1800, { isFinished: true });
const accept = async (): Promise<unknown> => ({ success: true });

function rateLimited(retryAfterMs: number) {
    return async () => {
        throw Object.assign(new Error("slow down"), {
            status: 429,
            retryAfterMs,
        });
    };
}

function setup(t: TestContext) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const writes: [number, boolean][] = [];
    const signals: AbortSignal[] = [];
    let reply = accept;
    const writer = new ProgressWriter({
        current: () => true,
        write: (sent, signal) => {
            writes.push([sent.currentTime, sent.isFinished]);
            signals.push(signal);
            return reply();
        },
        saved: () => undefined,
        failed: () => undefined,
        jitter: () => 0,
        now: Date.now,
    });
    const settle = () => new Promise<void>((done) => setImmediate(done));
    return {
        writer,
        writes,
        signals,
        replyWith: (next: typeof reply) => (reply = next),
        settle,
        tick: async (ms: number) => {
            t.mock.timers.tick(ms);
            await settle();
        },
    };
}

test("a remote state replaces the last save as the one not to repeat", async (t) => {
    const { writer, writes } = setup(t);
    await writer.submit(save(600));
    assert.equal(writer.adoptRemote(save(570), 600), true);
    assert.equal(await writer.submit(save(570)), true);
    assert.equal(writes.length, 1);
    // Thirty seconds of playback end at the old position.
    assert.equal(await writer.submit(save(600)), true);
    assert.equal(writes.length, 2);
    writer.adoptRemote(save(900), 600);
    assert.equal(await writer.submit(seek(600)), true);
    assert.equal(writes.length, 3);
});

test("a remote state never replaces a write in flight", async (t) => {
    const { writer, writes, signals, replyWith } = setup(t);
    const slow = Promise.withResolvers<unknown>();
    replyWith(() => slow.promise);
    const result = writer.submit(save(600));
    assert.equal(writer.adoptRemote(save(900), 600), false);
    assert.equal(signals[0].aborted, false);
    // The next save is queued behind the first one and is newer as well.
    const queued = writer.submit(save(610));
    assert.equal(writer.adoptRemote(save(900), 600), false);
    slow.resolve({ success: true });
    assert.equal(await result, false);
    assert.equal(await queued, true);
    assert.deepEqual(writes, [
        [600, false],
        [610, false],
    ]);
});

test("a remote state cancels a pending retry but keeps the cooldown", async (t) => {
    const { writer, writes, replyWith, settle, tick } = setup(t);
    replyWith(rateLimited(30_000));
    const result = writer.submit(save(600));
    await settle();
    replyWith(accept);
    assert.equal(writer.adoptRemote(save(900), 600), true);
    assert.equal(await result, false);
    await tick(10_000);
    const next = writer.submit(seek(600));
    await tick(19_999);
    assert.equal(writes.length, 1);
    await tick(1);
    assert.equal(await next, true);
    await tick(60_000);
    assert.deepEqual(writes, [
        [600, false],
        [600, false],
    ]);
});

test("a remote state never bypasses a cooldown beyond the retry budget", async (t) => {
    const { writer, writes, replyWith, tick } = setup(t);
    replyWith(rateLimited(120_000));
    assert.equal(await writer.submit(save(600)), false);
    replyWith(accept);
    assert.equal(writer.adoptRemote(save(900), 600), true);
    assert.equal(await writer.submit(save(930)), false);
    await tick(120_000);
    assert.equal(await writer.submit(save(930)), true);
    assert.equal(writes.length, 2);
});

for (const known of [true, false]) {
    const name = known ? "after a save" : "without an earlier save";
    test(`an idle player never reopens a finished episode ${name}`, async (t) => {
        const { writer, writes } = setup(t);
        if (known) await writer.submit(save(600));
        const before = writes.length;
        assert.equal(writer.adoptRemote(finished, 600), true);
        for (const passive of [
            save(600),
            save(599.1, { intent: "switch" }),
            save(1800),
        ])
            assert.equal(await writer.submit(passive), false);
        assert.equal(writes.length, before);

        assert.equal(await writer.submit(save(630)), true);
        assert.equal(await writer.submit(save(600)), true);
        assert.deepEqual(writes.slice(before), [
            [630, false],
            [600, false],
        ]);
    });
}

test("a seek to the stale position reopens a finished episode", async (t) => {
    const { writer, writes } = setup(t);
    writer.adoptRemote(finished, 600);
    assert.equal(await writer.submit(seek(600)), true);
    assert.deepEqual(writes, [[600, false]]);
});

test("only concurrent manual completions share a request", async (t) => {
    const { writer, writes } = setup(t);
    const complete = save(1800, { isFinished: true, intent: "complete" });
    const both = [writer.submit(complete), writer.submit(complete)];
    assert.deepEqual(await Promise.all(both), [true, true]);
    assert.equal(writes.length, 1);
    // The episode may have been replayed on another device since then.
    assert.equal(await writer.submit(complete), true);
    assert.equal(writes.length, 2);
});

test("an invalid remote state is refused", (t) => {
    const { writer } = setup(t);
    assert.equal(writer.adoptRemote(save(Number.NaN), 600), false);
});
