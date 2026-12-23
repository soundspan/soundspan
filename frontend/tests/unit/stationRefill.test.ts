import assert from "node:assert/strict";
import test from "node:test";
import { requestStationBatch } from "../../lib/station/stationRefill.ts";

const batch = { tracks: [], exhausted: false, sources: null };
const failure = (status?: number) =>
    Object.assign(new Error("failed"), status ? { status } : {});

/** Run a request whose attempts fail with the listed errors, then succeed. */
async function run(errors: Error[], isCurrent = () => true) {
    const waits: number[] = [];
    let attempts = 0;
    const result = await requestStationBatch({
        load: async () => {
            const error = errors[attempts++];
            if (error) throw error;
            return batch;
        },
        isCurrent,
        wait: async (ms) => void waits.push(ms),
    });
    return { result, attempts, waits };
}

test("retries twice with a growing delay", async () => {
    const { result, waits } = await run([failure(), failure(503)]);
    assert.equal(result.kind, "loaded");
    assert.deepEqual(waits, [1_000, 4_000]);
});

test("gives up after the third attempt", async () => {
    const { result, attempts } = await run(Array(9).fill(failure(500)));
    assert.equal(result.kind, "failed");
    assert.equal(attempts, 3);
});

test("does not repeat a request that the server rejects", async () => {
    const { result, attempts } = await run([failure(404)]);
    assert.equal(result.kind, "failed");
    assert.equal(attempts, 1);
    assert.equal((await run([failure(429)])).attempts, 2);
});

test("drops a reply and stops retrying once nobody waits", async () => {
    assert.equal((await run([], () => false)).result.kind, "stale");
    const { result, attempts } = await run([failure()], () => false);
    assert.equal(result.kind, "stale");
    assert.equal(attempts, 1);
});
