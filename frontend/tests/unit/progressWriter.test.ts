import assert from "node:assert/strict";
import test from "node:test";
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

function setup() {
    const writes: number[] = [];
    const signals: AbortSignal[] = [];
    let reply: () => Promise<unknown> = async () => ({ success: true });
    const writer = new ProgressWriter({
        current: () => true,
        write: (sent, signal) => {
            writes.push(sent.currentTime);
            signals.push(signal);
            return reply();
        },
        saved: () => undefined,
        failed: () => undefined,
        jitter: () => 0,
        now: () => 0,
    });
    return {
        writer,
        writes,
        signals,
        replyWith: (next: typeof reply) => (reply = next),
    };
}

const complete = { isFinished: true, intent: "complete" } as const;
for (const [name, repeat] of [
    ["seek", save(600, { intent: "seek" })],
    ["manual completion", save(1800, complete)],
    ["natural finish", save(1800, { isFinished: true })],
] as const) {
    test(`a repeated ${name} is sent again only after a remote change`, async () => {
        const { writer, writes } = setup();
        assert.equal(await writer.submit(repeat), true);
        assert.equal(await writer.submit(repeat), true);
        assert.equal(writes.length, 1);
        writer.noteRemoteChange(episode);
        assert.equal(await writer.submit(repeat), true);
        assert.equal(await writer.submit(repeat), true);
        assert.equal(writes.length, 2);
    });
}

test("an automatic repeat never overwrites the other device", async () => {
    const { writer, writes } = setup();
    await writer.submit(save(600));
    writer.noteRemoteChange(episode);
    await writer.submit(save(600));
    await writer.submit(save(600, { intent: "switch" }));
    assert.deepEqual(writes, [600]);
});

test("a remote change leaves the write in flight alone and then sends the seek", async () => {
    const { writer, writes, signals, replyWith } = setup();
    const slow = Promise.withResolvers<unknown>();
    replyWith(() => slow.promise);
    void writer.submit(save(600));
    writer.noteRemoteChange(episode);
    const seek = writer.submit(save(600, { intent: "seek" }));
    assert.deepEqual(writes, [600]);
    assert.equal(signals[0].aborted, false);
    replyWith(async () => ({ success: true }));
    slow.resolve({ success: true });
    assert.equal(await seek, true);
    assert.deepEqual(writes, [600, 600]);
});

test("a remote change to an unknown item is ignored", async () => {
    const { writer, writes } = setup();
    writer.noteRemoteChange(episode);
    await writer.submit(save(600));
    await writer.submit(save(600, { intent: "seek" }));
    assert.deepEqual(writes, [600]);
});
