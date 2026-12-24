import assert from "node:assert/strict";
import test from "node:test";
import { EpisodeListening } from "../../lib/audio/episodeListening";

function started(hasLookup = false) {
    const listening = new EpisodeListening();
    listening.start(hasLookup);
    return listening;
}
const reports = (listening: EpisodeListening, ...positions: number[]) =>
    positions.map((position) => listening.report(position, 0));

test("only forward movement counts as listening", () => {
    assert.deepEqual(reports(started(), 600, 600, 600.25, 600.25, 590, 591), [
        false,
        false,
        true,
        false,
        false,
        true,
    ]);
});

test("a jump is not listening", () => {
    const listening = started();
    reports(listening, 600, 601);
    listening.jump();
    assert.deepEqual(reports(listening, 900, 901), [false, true]);
});

test("nothing counts until the lookup is settled", () => {
    const listening = started(true);
    assert.deepEqual(reports(listening, 600, 601), [false, false]);
    listening.settle();
    assert.deepEqual(reports(listening, 602, 603), [false, true]);
});

test("a move counts from where it lands", () => {
    const listening = started(true);
    listening.waitFor(900, 1_000);
    assert.deepEqual(reports(listening, 601, 602, 901, 902), [
        false,
        false,
        false,
        true,
    ]);
});

test("a move that never lands expires", () => {
    const listening = started(true);
    listening.waitFor(900, 1_000);
    assert.equal(listening.report(601, 999), false);
    assert.equal(listening.report(602, 1_000), false);
    assert.equal(listening.report(603, 1_001), true);
});
