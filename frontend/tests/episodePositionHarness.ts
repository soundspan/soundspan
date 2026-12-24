import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import {
    answers,
    ControlledMedia,
    installBrowser,
    mountPlayer,
    run,
    settle,
    type Player,
} from "./continueEngineHarness";

const END = 1800;
interface Progress {
    currentTime: number;
    isFinished: boolean;
}
type Reply = () => Promise<unknown>;

/** Progress on the server. Accepted saves and other devices change it. */
let server: Progress;
/** Every position this player sent, accepted or not. */
let writes: number[];
let acceptSave: Reply;
let beforeAnswer: Reply;
/** An episode seek waits for the cache status before it moves the engine. */
let cacheStatus: Reply;
let player: Player;

function installServer() {
    Object.assign(answers, {
        getPodcastEpisodeStreamUrl: (_show: string, id: string) =>
            `https://stream.example/${id}.mp3`,
        getPodcastEpisodeCacheStatus: async () => {
            await cacheStatus();
            return { cached: false };
        },
        getPodcast: async () => {
            // Read first, so that a slow answer can be out of date.
            const progress = { ...server };
            await beforeAnswer();
            const episode = { id: "one", title: "One", duration: END };
            return { title: "Show", episodes: [{ ...episode, progress }] };
        },
        updatePodcastProgress: async (
            _show: string,
            _id: string,
            currentTime: number,
            _duration: number,
            isFinished: boolean,
        ) => {
            writes.push(currentTime);
            await acceptSave();
            server = { currentTime, isFinished };
            return { success: true };
        },
    });
}

const selection = (currentTime: number) => ({
    id: "show:one",
    title: "One",
    podcastTitle: "Show",
    coverUrl: null,
    duration: END,
    progress: { currentTime, progress: 1, isFinished: false },
});
const music = {
    id: "song",
    title: "Song",
    duration: 200,
    artist: { name: "Artist" },
    album: { title: "Album" },
};

function media() {
    const found = ControlledMedia.all.findLast(({ src }) =>
        src.endsWith("/one.mp3"),
    );
    assert.equal(found !== undefined, true, "the episode has a media element");
    return found as ControlledMedia;
}

async function finishLoading() {
    await act(async () => media().finishLoading(END));
    await settle();
}

/** Move the audio in steps and report its clock, as a browser does. */
async function listen(seconds: number) {
    const element = media();
    assert.equal(element.paused, false, "the episode is playing");
    const steps = 3;
    for (let step = 0; step < steps; step++) {
        await act(async () => {
            element.dispatchEvent(new ControlledMedia.NodeEvent("timeupdate"));
            // Howler polls the clock four times per second.
            await new Promise((resolve) => setTimeout(resolve, 260));
            element.currentTime += seconds / steps;
        });
    }
    await act(async () => {
        element.currentTime = Math.round(element.currentTime);
        element.dispatchEvent(new ControlledMedia.NodeEvent("timeupdate"));
        await new Promise((resolve) => setTimeout(resolve, 260));
    });
}

/** Playing without data: both engines keep reporting the same position. */
const stall = () => listen(0);

/** Open the page with a selection that an earlier visit stored. */
async function reload(storedTime: number) {
    const { createPlaybackStorageKeys } =
        await import("../lib/playbackStorage");
    const keys = createPlaybackStorageKeys("listener");
    assert.ok(keys.PLAYBACK_TYPE && keys.CURRENT_PODCAST);
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "podcast");
    localStorage.setItem(
        keys.CURRENT_PODCAST.current,
        JSON.stringify(selection(storedTime)),
    );
    player = await mountPlayer();
    await settle();
}

const play = () => run(player, (controls) => controls.play());
const pause = () => run(player, (controls) => controls.pause());
const seek = (time: number) => run(player, (controls) => controls.seek(time));
const switchToMusic = () => run(player, (controls) => controls.playNow(music));

/** Play here until 600 seconds and pause, with everything saved. */
async function pausedHere() {
    server = { currentTime: 590, isFinished: false };
    await reload(590);
    await finishLoading();
    await play();
    await listen(10);
    await pause();
    assert.deepEqual([server.currentTime, media().paused], [600, true]);
    writes = [];
}

/** Hold the next lookup until the listener has acted. */
async function actDuringLookup(action: () => Promise<unknown>) {
    const held = Promise.withResolvers<void>();
    beforeAnswer = () => held.promise;
    await play();
    await action();
    held.resolve();
    await settle();
}

const rejected = (status: number) => async () => {
    throw Object.assign(new Error("refused"), { status });
};

function testReload(engine: string) {
    for (const ready of ["before", "after"] as const)
        test(`${engine}: a reload continues at the phone's position when the audio is ready ${ready} playing`, async () => {
            server = { currentTime: 900, isFinished: false };
            await reload(600);
            if (ready === "before") await finishLoading();
            await settle();
            assert.deepEqual(writes, []);
            await play();
            if (ready === "after") await finishLoading();
            assert.equal(media().currentTime, 900);
            assert.equal(media().paused, false);
            await listen(10);
            await pause();
            assert.equal(Math.min(...writes) >= 900, true);
            assert.equal(server.currentTime, 910);
        });

    test(`${engine}: a restored player that never played writes nothing on a switch`, async () => {
        server = { currentTime: END, isFinished: true };
        await reload(600);
        await finishLoading();
        await switchToMusic();
        assert.deepEqual(writes, []);
        assert.equal(server.isFinished, true);
    });
}

function testStalledStart(engine: string) {
    test(`${engine}: buffering without progress is not listening`, async () => {
        server = { currentTime: 600, isFinished: false };
        await reload(600);
        await finishLoading();
        await play();
        server = { currentTime: END, isFinished: true };
        await stall();
        await pause();
        await switchToMusic();
        assert.deepEqual(writes, []);
        assert.equal(server.isFinished, true);
    });
}

/** Play after the phone moved to 900, with the move held before the engine. */
async function actBeforeLanding(action: () => Promise<unknown>) {
    await pausedHere();
    server = { currentTime: 900, isFinished: false };
    const held = Promise.withResolvers<void>();
    cacheStatus = () => held.promise;
    await play();
    assert.equal(media().currentTime, 600);
    await action();
    held.resolve();
    await settle();
}

function testPendingMove(engine: string) {
    test(`${engine}: a pause before the move lands keeps the phone's position`, async () => {
        await actBeforeLanding(async () => {
            await listen(1);
            await pause();
        });
        assert.equal(server.currentTime, 900);
        await switchToMusic();
        assert.equal(server.currentTime, 900);
    });

    test(`${engine}: listening counts once the move has landed`, async () => {
        await actBeforeLanding(() => listen(1));
        assert.equal(media().currentTime, 900);
        await listen(10);
        await pause();
        assert.equal(server.currentTime, 910);
    });

    test(`${engine}: listening after a seek before the move lands counts`, async () => {
        await actBeforeLanding(() => seek(50));
        assert.equal(media().currentTime, 50);
        await listen(10);
        await pause();
        assert.equal(server.currentTime, 60);
    });
}

/** Seek, play on and pause while the engine move and the save both wait. */
async function pauseBeforeSeekLands(targets: number[]) {
    const held = Promise.withResolvers<void>();
    cacheStatus = () => held.promise;
    acceptSave = () => held.promise;
    for (const target of targets) await seek(target);
    await play();
    await listen(1);
    await pause();
    held.resolve();
    await settle();
}

function testPendingSeek(engine: string) {
    for (const [name, targets] of [
        ["forwards", [900]],
        ["backwards", [50]],
        ["several times", [900, 300, 700]],
    ] as const)
        test(`${engine}: a pause keeps a seek ${name} that has not landed`, async () => {
            await pausedHere();
            await play();
            await listen(10);
            await pauseBeforeSeekLands([...targets]);
            const target = targets.at(-1);
            assert.equal(server.currentTime, target);
            assert.equal(media().currentTime, target);
            await switchToMusic();
            assert.equal(server.currentTime, target);
        });

    test(`${engine}: playing on after a paused seek keeps its target`, async () => {
        await pausedHere();
        await pauseBeforeSeekLands([900]);
        assert.equal(server.currentTime, 900);
        assert.equal(media().currentTime, 900);
    });

    test(`${engine}: listening after a seek has landed counts`, async () => {
        await pausedHere();
        await play();
        await listen(10);
        await seek(900);
        await listen(10);
        await pause();
        assert.equal(server.currentTime, 910);
    });
}

function testPausedTab(engine: string) {
    for (const elsewhere of [900, 300])
        test(`${engine}: playing on continues at ${elsewhere} from another device`, async () => {
            await pausedHere();
            server = { currentTime: elsewhere, isFinished: false };
            await play();
            assert.equal(media().currentTime, elsewhere);
            assert.equal(media().paused, false);

            await seek(600);
            assert.equal(server.currentTime, 600);
        });

    test(`${engine}: a paused player leaves an episode finished elsewhere`, async () => {
        await pausedHere();
        server = { currentTime: END, isFinished: true };
        await settle();
        await switchToMusic();
        assert.deepEqual(writes, []);
    });

    test(`${engine}: playing on ignores a finish elsewhere`, async () => {
        await pausedHere();
        server = { currentTime: END, isFinished: true };
        await play();
        assert.equal(media().currentTime, 600);
    });

    test(`${engine}: an ordinary pause and play does not seek`, async () => {
        await pausedHere();
        await play();
        await listen(1);
        assert.equal(media().currentTime, 601);
        assert.deepEqual(writes, []);
    });

    for (const [name, status] of [
        ["failed", 403],
        ["is waiting for a retry", 503],
    ] as const)
        test(`${engine}: playing on keeps the position when its save ${name}`, async () => {
            await pausedHere();
            await play();
            await listen(100);
            acceptSave = rejected(status);
            await pause();
            assert.equal(server.currentTime, 600);
            await play();
            assert.equal(media().currentTime, 700);
        });
}

function testInterruptedLookup(engine: string) {
    test(`${engine}: a seek during the lookup wins`, async () => {
        await pausedHere();
        server = { currentTime: 900, isFinished: false };
        await actDuringLookup(() => seek(50));
        assert.equal(media().currentTime, 50);
    });

    test(`${engine}: a short listen during the lookup never overwrites the phone`, async () => {
        await pausedHere();
        server = { currentTime: 900, isFinished: false };
        await actDuringLookup(async () => {
            await listen(1);
            await pause();
        });
        assert.equal(media().currentTime, 601);
        await switchToMusic();
        assert.deepEqual(writes, []);
        assert.equal(server.currentTime, 900);
    });

    test(`${engine}: listening counts again once the lookup has settled`, async () => {
        await pausedHere();
        await actDuringLookup(() => listen(1));
        await listen(4);
        await pause();
        assert.equal(server.currentTime, 605);
    });

    test(`${engine}: listening after a seek during the lookup counts`, async () => {
        await pausedHere();
        await actDuringLookup(() => seek(50));
        await listen(10);
        await pause();
        assert.equal(server.currentTime, 60);
    });

    test(`${engine}: a switch during the lookup wins`, async () => {
        await pausedHere();
        server = { currentTime: 900, isFinished: false };
        await actDuringLookup(switchToMusic);
        assert.equal(ControlledMedia.all.at(-1)?.currentTime, 0);
        assert.deepEqual(writes, []);
    });

    test(`${engine}: a manual completion during the lookup wins`, async () => {
        await pausedHere();
        server = { currentTime: 900, isFinished: false };
        await actDuringLookup(() =>
            run(player, (controls) => {
                void controls.saveProgress({
                    kind: "podcast",
                    id: "show:one",
                    currentTime: END,
                    duration: END,
                    isFinished: true,
                    intent: "complete",
                });
            }),
        );
        assert.equal(media().currentTime, 600);
        assert.equal(server.isFinished, true);
    });

    test(`${engine}: a lookup without an answer changes nothing`, async () => {
        await pausedHere();
        beforeAnswer = rejected(500);
        await play();
        assert.equal(media().currentTime, 600);
        assert.equal(media().paused, false);
    });
}

function testUnsavedListening(engine: string) {
    test(`${engine}: a switch saves the position that a failed pause lost`, async () => {
        await pausedHere();
        await play();
        await listen(100);
        acceptSave = rejected(403);
        await pause();
        assert.equal(server.currentTime, 600);
        acceptSave = async () => {};
        await switchToMusic();
        assert.equal(server.currentTime, 700);
    });

    test(`${engine}: a slow save does not cover the listening after it`, async () => {
        await pausedHere();
        await play();
        await listen(100);
        const slow = Promise.withResolvers<void>();
        acceptSave = () => slow.promise;
        await pause();
        await play();
        await listen(20);
        acceptSave = async () => {};
        slow.resolve();
        await settle();
        assert.equal(server.currentTime, 700);
        await switchToMusic();
        assert.equal(server.currentTime, 720);
    });

    test(`${engine}: a switch after an unsaved seek saves the target`, async () => {
        await pausedHere();
        await play();
        await listen(100);
        acceptSave = rejected(403);
        await seek(50);
        await pause();
        acceptSave = async () => {};
        await switchToMusic();
        assert.equal(server.currentTime, 50);
    });

    test(`${engine}: a saved pause leaves nothing for a later switch`, async () => {
        await pausedHere();
        server = { currentTime: 900, isFinished: false };
        await switchToMusic();
        assert.equal(server.currentTime, 900);
    });
}

/** Prove shared positions with the real controls, writer, player and engine. */
export function testEpisodePositions(engine: "native" | "howler") {
    installBrowser(engine);
    installServer();
    beforeEach(() => {
        writes = [];
        acceptSave = async () => {};
        beforeAnswer = async () => {};
        cacheStatus = async () => {};
    });
    afterEach(async () => {
        await player.close();
        localStorage.clear();
    });
    after(() => GlobalRegistrator.unregister());
    testReload(engine);
    testStalledStart(engine);
    testPausedTab(engine);
    testPendingMove(engine);
    testPendingSeek(engine);
    testInterruptedLookup(engine);
    testUnsavedListening(engine);
}
