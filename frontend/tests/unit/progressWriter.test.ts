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

for (const [name, choice] of [
    ["manual completions", complete],
    ["seeks", { ...complete, isFinished: false, intent: "seek" }],
] as const) {
    test(`only concurrent identical ${name} share a request`, async () => {
        let writes = 0;
        const writer = setup(async () => {
            writes += 1;
            return { success: true };
        });
        const both = [writer.submit(choice), writer.submit(choice)];
        assert.deepEqual(await Promise.all(both), [true, true]);
        assert.equal(writes, 1);
        // Another device may have changed the episode since then.
        assert.equal(await writer.submit(choice), true);
        assert.equal(writes, 2);
    });
}
