import assert from "node:assert/strict";
import test from "node:test";
import { createPlayTracker } from "../../lib/audio/playTracker";
import { isCompletedListen } from "../../lib/audio/playSession";

/** Drives a tracker like the player does and counts what it reports. */
function createPlayer(durationSec: number | null = 200) {
    const plays: Array<{ trackId: string; completions: number }> = [];
    const starts: number[] = [];
    const finished: number[] = [];
    const tracker = createPlayTracker({
        recordFinished(track, startedAt) {
            assert.ok("trackId" in track);
            plays.push({ trackId: track.trackId, completions: 1 });
            finished.push(startedAt.getTime());
        },
        begin(track, startedAt) {
            starts.push(startedAt.getTime());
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
        starts,
        finished,
        now: () => atMs,
        tick,
        tracker,
        /** Selects a track while the engine is still at the given position. */
        select: (
            trackId: string | null,
            occurrence: number,
            leftAtSec: number | null = null,
        ) =>
            tracker.select(
                trackId === null
                    ? null
                    : {
                          trackId,
                          occurrence,
                          track: { trackId },
                          durationSec,
                      },
                () => ({
                    type: "left",
                    positionSec: leftAtSec,
                    atMs,
                    durationSec,
                }),
            ),
        /** Seeks like the engines do: they leave the old position first. */
        seek(fromSec: number, toSec: number, isPlaying = true) {
            this.pause(fromSec);
            tracker.observe({
                type: "seeked",
                positionSec: toSec,
                atMs,
                isPlaying,
            });
        } /** Plays one second per tick from one position to another. */,
        play(fromSec: number, toSec: number) {
            for (let sec = fromSec; sec <= toSec; sec += 1) tick(sec);
        },
        pass: (seconds: number) => {
            atMs += seconds * 1000;
        },
        pause: (positionSec: number | null) =>
            tracker.observe({
                type: "left",
                positionSec,
                atMs,
                durationSec,
            }),
        end: () => tracker.observe({ type: "ended", atMs, durationSec }),
    };
}

function startedPlayer(durationSec?: number | null) {
    const player = createPlayer(durationSec);
    player.select("a", 1);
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
    player.select(null, 0);
    player.play(0, 150);
    assert.equal(player.plays.length, 0);
});

test("pause, resume and stalls keep the play and add no heard time", () => {
    const player = startedPlayer();
    player.play(0, 60);
    player.pause(60);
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
    player.seek(10, 150);
    player.play(150, 190);
    player.seek(190, 0);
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
    player.pause(10);
    player.pass(600);
    player.tick(140);
    player.play(141, 150);
    assert.equal(player.plays[0].completions, 0);
});

test("engine recovery that reloads the source keeps the play", () => {
    const player = startedPlayer();
    player.play(0, 50);
    player.tick(0);
    player.seek(0, 50);
    player.play(50, 120);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("repeat-one records and completes each repetition", () => {
    const player = startedPlayer();
    player.play(0, 200);
    player.end();
    player.seek(200, 0);
    player.play(0, 200);
    assert.deepEqual(player.plays, [
        { trackId: "a", completions: 1 },
        { trackId: "a", completions: 1 },
    ]);
});

test("playing again after the end is another play", () => {
    const player = startedPlayer();
    player.play(0, 200);
    player.end();
    player.pause(200);
    player.pass(3600);
    player.play(0, 3);
    assert.equal(player.plays.length, 2);
});

test("seeking back into the track after the end keeps the play", () => {
    const player = startedPlayer();
    player.play(0, 200);
    player.end();
    player.seek(200, 100);
    player.play(100, 150);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("selecting the same track again is another play", () => {
    const player = startedPlayer();
    player.play(0, 5);
    player.select("a", 2);
    player.play(5, 10);
    assert.equal(player.plays.length, 2);
});

test("an unchanged occurrence keeps the play when the track is refreshed", () => {
    const player = startedPlayer();
    player.play(0, 5);
    player.select("a", 1);
    player.play(6, 10);
    assert.equal(player.plays.length, 1);
});

test("a track change starts a play of the next track", () => {
    const player = startedPlayer();
    player.play(0, 5);
    player.select("b", 1);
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

test("a song that finishes while progress is frozen completes at its end", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pass(190);
    player.end();
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
    player.play(0, 5);
    assert.equal(player.plays.length, 2);
});

test("a song that is frozen from its first position starts and completes", () => {
    const player = startedPlayer();
    player.tick(0);
    const startedAt = player.now();
    player.pass(200);
    player.end();
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
    assert.deepEqual(player.finished, [startedAt]);
    assert.deepEqual(player.starts, []);
});

test("seeking to the end credits nothing", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pass(300);
    player.seek(10, 199);
    player.end();
    assert.equal(player.plays[0].completions, 0);
});

test("an end sooner than playback could reach it credits nothing", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pass(5);
    player.end();
    assert.equal(player.plays[0].completions, 0);
});

test("a pause longer than the rest of the song is not heard time", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pause(10);
    player.pass(600);
    player.end();
    assert.equal(player.plays[0].completions, 0);
});

test("an end with an unknown duration credits nothing", () => {
    const player = startedPlayer(null);
    player.play(0, 10);
    player.pass(600);
    player.end();
    assert.equal(player.plays[0].completions, 0);
});

test("a play is dated at its first trusted position", () => {
    const player = startedPlayer();
    player.tick(0);
    const startedAt = player.now();
    player.play(1, 5);
    assert.deepEqual(player.starts, [startedAt]);
});

test("a song locked, paused, resumed and finished without progress completes", () => {
    const player = startedPlayer(300);
    player.play(0, 40);
    player.pass(70);
    player.pause(110);
    assert.equal(player.plays[0].completions, 0);
    player.pass(600);
    player.tick(110, 0);
    player.pass(190);
    player.end();
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
});

test("a pause credits no more than the elapsed time", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pass(5);
    player.pause(150);
    assert.equal(player.plays[0].completions, 0);
});

test("a pause of another source credits nothing", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pass(300);
    player.pause(null);
    player.end();
    assert.equal(player.plays[0].completions, 0);
});

test("leaving a song after frozen progress credits it before the next one", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pass(100);
    player.select("b", 2, 110);
    assert.deepEqual(player.plays, [{ trackId: "a", completions: 1 }]);
    player.select("b", 3, null);
    player.end();
    assert.equal(player.plays.length, 1);
});

test("a seek credits frozen progress and trusts its target", () => {
    const player = startedPlayer(300);
    player.play(0, 10);
    player.pass(70);
    player.seek(80, 20);
    assert.equal(player.plays[0].completions, 0);
    player.pass(80);
    player.select(null, 0, 100);
    assert.equal(player.plays[0].completions, 1);
});

test("a paused seek trusts nothing until playback resumes", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.pause(10);
    player.seek(10, 50, false);
    player.pass(600);
    player.select(null, 0, 190);
    assert.equal(player.plays[0].completions, 0);
});

test("a start that stalls credits nothing", () => {
    const player = startedPlayer();
    player.tick(0);
    player.pass(600);
    player.select("b", 2, 0);
    assert.equal(player.plays.length, 0);
});

test("a clock that runs on past the end credits only the song", () => {
    const player = startedPlayer();
    player.play(0, 10);
    player.seek(10, 190);
    player.pass(150);
    player.tick(340, 0);
    player.pause(340);
    assert.equal(player.plays[0].completions, 0);
    player.end();
    assert.equal(player.plays[0].completions, 0);
});
