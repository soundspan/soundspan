import assert from "node:assert/strict";
import test from "node:test";
import {
    ProgressWriter,
    type ProgressSave,
} from "../../lib/audio/progressWriter";

const complete: ProgressSave = {
    kind: "podcast",
    id: "show:one",
    currentTime: 1800,
    duration: 1800,
    isFinished: true,
    intent: "complete",
};

function setup(write: (save: ProgressSave) => Promise<unknown>) {
    return new ProgressWriter({
        current: () => true,
        write,
        saved: () => undefined,
        failed: () => undefined,
        jitter: () => 0,
        now: () => 0,
    });
}

test("only concurrent manual completions share a request", async () => {
    let writes = 0;
    const writer = setup(async () => {
        writes += 1;
        return { success: true };
    });
    const both = [writer.submit(complete), writer.submit(complete)];
    assert.deepEqual(await Promise.all(both), [true, true]);
    assert.equal(writes, 1);
    // The episode may have been replayed on another device since then.
    assert.equal(await writer.submit(complete), true);
    assert.equal(writes, 2);
});
