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

test("nothing counts until the lookup is over", () => {
    const listening = started(true);
    assert.deepEqual(reports(listening, 600, 601), [false, false]);
    listening.endLookup();
    assert.deepEqual(reports(listening, 602, 603), [false, true]);
});

test("a seek counts from where it lands, also in the next playback", () => {
    const listening = started();
    reports(listening, 600, 601);
    listening.waitFor(300, 1_000);
    listening.waitFor(900, 1_000);
    assert.deepEqual(reports(listening, 301, 602), [false, false]);
    listening.start(false);
    assert.deepEqual(reports(listening, 602, 603, 901, 902), [
        false,
        false,
        false,
        true,
    ]);
});

test("a seek that never lands expires", () => {
    const listening = started();
    listening.waitFor(900, 1_000);
    assert.equal(listening.report(601, 999), false);
    assert.equal(listening.report(602, 1_000), false);
    assert.equal(listening.report(603, 1_001), true);
});

test("another episode does not wait for the last one's seek", () => {
    const listening = started();
    listening.waitFor(900, 1_000);
    listening.reset();
    assert.deepEqual(reports(listening, 1, 2), [false, true]);
});
