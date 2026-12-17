import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldRetryQuery } from "../../lib/queryRetryPolicy";

const failed = (status?: number) =>
    Object.assign(new Error("failed"), status ? { status } : {});

test("a read that timed out in the browser gets one more attempt", () => {
    assert.equal(shouldRetryQuery(0, failed(408)), true);
    assert.equal(shouldRetryQuery(1, failed(408)), false);
});

test("auth, missing and gateway-timeout replies are final", () => {
    for (const status of [401, 403, 404, 504])
        assert.equal(shouldRetryQuery(0, failed(status)), false);
});

test("other failures get one more attempt, including values without a status", () => {
    assert.equal(shouldRetryQuery(0, failed(500)), true);
    assert.equal(shouldRetryQuery(0, new TypeError("offline")), true);
    assert.equal(shouldRetryQuery(0, null), true);
    assert.equal(shouldRetryQuery(1, failed(500)), false);
});
