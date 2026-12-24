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
    assert.equal(searchMatchStore.isFresh("missing"), true);
    assert.equal(searchMatchStore.isFresh("unknown"), false);

    t.mock.timers.tick(5 * 60 * 1000);
    assert.equal(searchMatchStore.isFresh("found"), true);
    assert.equal(searchMatchStore.isFresh("missing"), false);
});

test("clearing tells the lists on screen", () => {
    searchMatchStore.save([["found", match]]);
    let calls = 0;
    const stop = searchMatchStore.subscribe(() => calls++);
    const before = searchMatchStore.version();

    searchMatchStore.clear();

    assert.equal(calls, 1);
    assert.notEqual(searchMatchStore.version(), before);
    assert.equal(searchMatchStore.read("found"), null);
    stop();
});

test("a match found without every service is asked again later", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    searchMatchStore.save([["fallback", match]], { isFinal: false });
    assert.equal(searchMatchStore.read("fallback"), match);

    t.mock.timers.tick(5 * 60 * 1000);
    assert.equal(searchMatchStore.isFresh("fallback"), false);
    // The song stays playable until the new lookup answers.
    assert.equal(searchMatchStore.read("fallback"), match);
});

test("an account change voids lookups and availability that are under way", async () => {
    const release = searchMatchStore.claim(["song"]);
    assert.equal(searchMatchStore.isPending("song"), true);
    await searchMatchStore.isAvailable("user:tidal", async () => false);

    searchMatchStore.clear();

    assert.equal(searchMatchStore.isPending("song"), false);
    const replacement = searchMatchStore.claim(["song"]);
    assert.equal(release(), false);
    assert.equal(searchMatchStore.isPending("song"), true);
    assert.equal(replacement(), true);
    const available = await searchMatchStore.isAvailable(
        "user:tidal",
        async () => true,
    );
    assert.equal(available, true);
});

test("an overlapping lookup neither frees nor overwrites a song", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    const first = searchMatchStore.claim(["one"]);
    const second = searchMatchStore.claim(["other"]);
    first(["one", "other"]);
    assert.equal(searchMatchStore.isPending("other"), true);
    second();

    searchMatchStore.save([["kept", match]], { isFinal: false });
    searchMatchStore.save([["kept", null]], { isFinal: false });
    assert.equal(searchMatchStore.read("kept"), match);
    t.mock.timers.tick(5 * 60 * 1000);
    searchMatchStore.save([["kept", null]], { isFinal: false });
    assert.equal(searchMatchStore.read("kept"), null);
});

test("a song is wanted while any list shows it", () => {
    const leaveFirst = searchMatchStore.want(["a", "b"]);
    const leaveSecond = searchMatchStore.want(["b"]);
    leaveFirst();
    assert.equal(searchMatchStore.isWanted("a"), false);
    assert.equal(searchMatchStore.isWanted("b"), true);
    leaveSecond();
    assert.equal(searchMatchStore.isWanted("b"), false);
});

test("a watcher learns that the listener changed", () => {
    const isCurrent = searchMatchStore.watch();
    assert.equal(isCurrent(), true);
    searchMatchStore.clear();
    assert.equal(isCurrent(), false);
});
