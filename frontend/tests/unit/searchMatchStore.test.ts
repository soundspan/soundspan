import assert from "node:assert/strict";
import test from "node:test";
import { searchMatchStore } from "../../lib/searchMatchStore";

const match = { source: "tidal" as const, tidalTrackId: 1 };

test("a found match stays and a miss is asked again later", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    searchMatchStore.save([
        ["found", match],
        ["missing", null],
    ]);
    assert.equal(searchMatchStore.read("found"), match);
    assert.equal(searchMatchStore.read("missing"), null);
    assert.equal(searchMatchStore.read("unknown"), undefined);

    t.mock.timers.tick(5 * 60 * 1000);
    assert.equal(searchMatchStore.read("found"), match);
    assert.equal(searchMatchStore.read("missing"), undefined);
});

test("clearing tells the lists on screen", () => {
    searchMatchStore.save([["found", match]]);
    let calls = 0;
    const stop = searchMatchStore.subscribe(() => calls++);
    const before = searchMatchStore.version();

    searchMatchStore.clear();

    assert.equal(calls, 1);
    assert.notEqual(searchMatchStore.version(), before);
    assert.equal(searchMatchStore.read("found"), undefined);
    stop();
});
