import assert from "node:assert/strict";
import test from "node:test";
import { createPlayTracker } from "../../lib/audio/playTracker";
import { isCompletedListen } from "../../lib/audio/playSession";
import type { PlayOccurrence } from "../../lib/audio/playSession";

/** Drives a tracker like the player does and counts what it reports. */
function createPlayer(durationSec: number | null = 200) {
    const plays: Array<{ trackId: string; completions: number }> = [];
    const tracker = createPlayTracker({
        begin(track) {
            assert.ok("trackId" in track);
            const play = { trackId: track.trackId, completions: 0 };
            plays.push(play);
            return () => {
                play.completions += 1;
            };
        },
    });
    let atMs = 0;
    const tick = (positionSec: number, elapsedSec = 1) => {
        atMs += elapsedSec * 1000;
        tracker.observe({ type: "position", positionSec, atMs, durationSec });
    };
    return {
        plays,
        tick,
        tracker,
        select: (occurrence: PlayOccurrence | null) =>
            tracker.select(
                occurrence && {
                    ...occurrence,
                    track: { trackId: occurrence.trackId },
                },
            ),
        /** Plays one second per tick from one position to another. */
        play(fromSec: number, toSec: number) {
            for (let sec = fromSec; sec <= toSec; sec += 1) tick(sec);
        },
        pass: (seconds: number) => {
            atMs += seconds * 1000;
        },
    };
}

const queue = ["a", "b"];
const first = { trackId: "a", queue, index: 0 };

function startedPlayer(durationSec?: number | null) {
    const player = createPlayer(durationSec);
    player.select(first);
    return player;
}

test("a play starts when the position advances, not when it is reported", () => {
    const player = startedPlayer();
    player.tick(0);
    player.tick(0);
    assert.equal(player.plays.length, 0);
    player.tick(0.5);
    player.tick(1.5);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 0 }]);
});

test("nothing is recorded without a music selection", () => {
    const player = startedPlayer();
    player.select(null);
    player.play(0, 150);
    assert.equal(player.plays.length, 0);
});

test("pause, resume and stalls keep the play and add no heard time", () => {
    const player = startedPlayer();
    player.play(0, 60);
    player.tracker.observe({ type: "paused" });
    player.pass(600);
    player.play(60, 99);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 0 }]);
    player.tick(99, 30);
    player.play(100, 102);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("seeks keep the play and add no heard time", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.tracker.observe({ type: "seeked", positionSec: 150 });
    player.play(150, 190);
    player.tracker.observe({ type: "seeked", positionSec: 0 });
    player.play(0, 40);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 0 }]);
    player.play(41, 60);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("a jump without a seek event is not heard time", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.play(120, 150);
    assert.equal(player.plays[0].completions, 0);
});

test("a seek while paused is not counted as time spent listening", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.tracker.observe({ type: "paused" });
    player.pass(600);
    player.tick(140);
    player.play(141, 150);
    assert.equal(player.plays[0].completions, 0);
});

test("engine recovery that reloads the source keeps the play", () => {
    const player = startedPlayer();
    player.play(0, 50);
    player.tick(0);
    player.tracker.observe({ type: "seeked", positionSec: 50 });
    player.play(50, 120);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("repeat-one records and completes each repetition", () => {
    const player = startedPlayer();
    player.play(0, 200);
    player.tracker.observe({ type: "ended" });
    player.tracker.observe({ type: "seeked", positionSec: 0 });
    player.play(0, 200);
    assert.deepEqual(player.plays, [
        { trackId: "a", completions: 1 },
        { trackId: "a", completions: 1 },
    ]);
});

test("playing again after the end is another play", () => {
    const player = startedPlayer();
    player.play(0, 200);
    player.tracker.observe({ type: "ended" });
    player.tracker.observe({ type: "paused" });
    player.pass(3600);
    player.play(0, 3);
    assert.equal(player.plays.length, 2);
});

test("seeking back into the track after the end keeps the play", () => {
    const player = startedPlayer();
    player.play(0, 200);
    player.tracker.observe({ type: "ended" });
    player.tracker.observe({ type: "seeked", positionSec: 100 });
    player.play(100, 150);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("the same track at another queue position is another play", () => {
    const player = createPlayer();
    const twice = ["a", "a"];
    player.select({ trackId: "a", queue: twice, index: 0 });
    player.play(0, 5);
    player.select({ trackId: "a", queue: twice, index: 1 });
    player.play(5, 10);
    assert.equal(player.plays.length, 2);
});

test("editing the queue or refreshing the track keeps the play", () => {
    const player = startedPlayer();
    player.play(0, 5);
    player.select({ trackId: "a", queue: ["x", "a", "b"], index: 1 });
    player.play(6, 10);
    player.select({ trackId: "a", queue: ["a"], index: 0 });
    player.play(11, 15);
    assert.equal(player.plays.length, 1);
});

test("a track change starts a play of the next track", () => {
    const player = startedPlayer();
    player.play(0, 5);
    player.select({ trackId: "b", queue, index: 1 });
    player.play(0, 5);
    assert.deepEqual(
        player.plays.map((play) => play.trackId),
        ["a", "b"],
    );
});

test("a track of 30 seconds or less starts but never completes", () => {
    const player = startedPlayer(30);
    player.play(0, 30);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 0 }]);
});

test("a listen completes at half the duration or 4 minutes", () => {
    assert.equal(isCompletedListen(30, 30), false);
    assert.equal(isCompletedListen(15.4, 31), false);
    assert.equal(isCompletedListen(15.5, 31), true);
    assert.equal(isCompletedListen(239, 3600), false);
    assert.equal(isCompletedListen(240, 3600), true);
});

test("an unknown duration completes after 4 minutes", () => {
    assert.equal(isCompletedListen(239, null), false);
    assert.equal(isCompletedListen(240, null), true);
});
