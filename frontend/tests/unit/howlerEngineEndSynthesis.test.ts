import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { after, before, type TestContext } from "node:test";
import type { Howl, HowlOptions } from "howler";

type HowlCallback = (...args: unknown[]) => void;

class StubMediaElement extends EventTarget {
    ended = false;
    currentTime = 0;
}

class StubHowl {
    static readonly instances: StubHowl[] = [];

    readonly _sounds: Array<{ _node: StubMediaElement }>;
    playCalls = 0;
    unloadCalls = 0;
    pauseCalls = 0;

    private readonly callbacks = new Map<string, Set<HowlCallback>>();
    readonly options: HowlOptions;

    constructor(options: HowlOptions) {
        this.options = options;
        this._sounds = [{ _node: new StubMediaElement() }];
        StubHowl.instances.push(this);
    }

    finishLoad(): void {
        this.fire("load");
    }

    fire(
        event:
            | "load"
            | "play"
            | "pause"
            | "end"
            | "stop"
            | "seek"
            | "playerror"
            | "loaderror"
            | "unlock",
        error: unknown = "fixture-error",
    ): void {
        this.options[`on${event}`]?.(1, error);
        this.callbacks.get(event)?.forEach((callback) => callback(1, error));
    }

    off(event: string, callback?: HowlCallback) {
        if (callback) this.callbacks.get(event)?.delete(callback);
        else this.callbacks.delete(event);
        return this;
    }

    duration(): number {
        return 240;
    }

    fade(): this {
        return this;
    }

    on(event: string, callback: HowlCallback): this {
        const callbacks = this.callbacks.get(event) ?? new Set();
        callbacks.add(callback);
        this.callbacks.set(event, callbacks);
        return this;
    }

    once(event: string, callback: HowlCallback): this {
        return this.on(event, callback);
    }

    pause(): this {
        this.pauseCalls++;
        return this;
    }

    play(): number {
        this.playCalls += 1;
        return this.playCalls;
    }

    playing(): boolean {
        return false;
    }

    position = 0;
    seek(target?: number): number {
        if (target !== undefined) this.position = target;
        return this.position;
    }

    stop(): this {
        return this;
    }

    unload(): null {
        this.unloadCalls++;
        return null;
    }

    volume(): number {
        return 1;
    }
}

const require = createRequire(import.meta.url);
const howlerModule = require("howler") as { Howl: typeof Howl };
const OriginalHowl = howlerModule.Howl;
const originalMediaElement = Object.getOwnPropertyDescriptor(
    globalThis,
    "HTMLMediaElement",
);

howlerModule.Howl = StubHowl as unknown as typeof Howl;
let HowlerEngine: (typeof import("../../lib/howler-engine"))["HowlerEngine"];

before(async () => {
    Object.defineProperty(globalThis, "HTMLMediaElement", {
        configurable: true,
        value: StubMediaElement,
    });
    ({ HowlerEngine } = await import("../../lib/howler-engine"));
});

after(() => {
    howlerModule.Howl = OriginalHowl;
    if (originalMediaElement) {
        Object.defineProperty(
            globalThis,
            "HTMLMediaElement",
            originalMediaElement,
        );
    } else {
        Reflect.deleteProperty(globalThis, "HTMLMediaElement");
    }
});

test("notifyTrackEnded re-emits a consumed end when the media node ended", (t) => {
    const engine = new HowlerEngine();
    t.after(() => engine.destroy());
    engine.load("https://stream.example/ended.flac");
    const howl = StubHowl.instances.at(-1);
    assert.ok(howl);
    howl._sounds[0]._node.ended = true;

    let endEvents = 0;
    engine.on("end", () => {
        endEvents += 1;
    });

    assert.equal(engine.getState().isPlaying, false);
    engine.notifyTrackEnded();
    assert.equal(endEvents, 1);
});

test("notifyTrackEnded does not emit before the media node ends", (t) => {
    const engine = new HowlerEngine();
    t.after(() => engine.destroy());
    engine.load("https://stream.example/playing.flac");
    const howl = StubHowl.instances.at(-1);
    assert.ok(howl);
    howl._sounds[0]._node.ended = false;

    let endEvents = 0;
    engine.on("end", () => {
        endEvents += 1;
    });

    engine.notifyTrackEnded();
    assert.equal(endEvents, 0);
});

test("preloaded promotion emits load and autoplays after only a microtask flush", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const engine = new HowlerEngine();
    t.after(() => engine.destroy());
    const src = "https://stream.example/preloaded.flac";

    engine.preload(src, "flac");
    const preloadedHowl = StubHowl.instances.at(-1);
    assert.ok(preloadedHowl);
    preloadedHowl.finishLoad();

    let loadEvents = 0;
    engine.load(src, true, "flac");
    engine.on("load", () => {
        loadEvents += 1;
    });

    assert.equal(loadEvents, 0);
    assert.equal(preloadedHowl.playCalls, 0);
    await Promise.resolve();
    assert.equal(loadEvents, 1);
    assert.equal(preloadedHowl.playCalls, 1);
});

const first = "https://stream.example/first.flac";
const second = "https://stream.example/second.mp3";

function fixture(t: TestContext) {
    const engine = new HowlerEngine();
    t.after(() => engine.destroy());
    const events: string[] = [];
    const observed = [
        "load",
        "loaderror",
        "play",
        "playerror",
        "pause",
        "end",
        "seek",
        "stop",
    ] as const;
    for (const event of observed) engine.on(event, () => events.push(event));
    return { engine, events };
}

function latest() {
    const howl = StubHowl.instances.at(-1);
    assert.ok(howl);
    return howl;
}

test("load failures expose media codes and safe recovery hints only", (t) => {
    const { engine } = fixture(t);
    const failures: unknown[] = [];
    engine.on("loaderror", (data) => failures.push(data));
    for (const detail of [
        2,
        "network error on " + first,
        new Error("received 503 for " + second),
        { url: first },
        123456,
    ]) {
        engine.load(first, true);
        latest().fire("loaderror", detail);
    }
    assert.deepEqual(failures, [
        { error: 2, code: "2" },
        { error: "network error" },
        { error: "temporarily unavailable" },
        { error: "Load failed" },
        { error: "Load failed" },
    ]);
});

test("play failures never forward stream addresses to listeners", (t) => {
    const { engine } = fixture(t);
    const failures: unknown[] = [];
    engine.on("playerror", (data) => failures.push(data));
    engine.load(first, true);
    latest().finishLoad();
    latest().fire("playerror", new Error("Could not play " + first));
    assert.deepEqual(failures, [{ error: "Playback failed" }]);
});

function android(t: TestContext) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { userAgent: "Android 10; wv" },
    });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    });
}

test("stop retires a loading source even when Howler delivers queued callbacks", (t) => {
    const { engine, events } = fixture(t);
    engine.load(first, true);
    const old = latest();
    engine.stop();
    old.finishLoad();
    old.fire("play");
    old.fire("loaderror");
    assert.equal(old.playCalls, 0);
    assert.equal(old.unloadCalls, 1);
    assert.deepEqual(events, ["stop"]);
    assert.equal(engine.getState().isPlaying, false);
});

test("replacing a load ignores its callbacks even when the URL is reused", (t) => {
    const { engine, events } = fixture(t);
    engine.load(first, true);
    const old = latest();
    engine.load(second, false);
    engine.load(first, false);
    const current = latest();
    old.finishLoad();
    old.fire("play");
    old.fire("seek");
    old.fire("pause");
    old.fire("stop");
    old.fire("playerror");
    old.fire("loaderror");
    current.finishLoad();
    assert.equal(current.playCalls, 0);
    assert.equal(current.unloadCalls, 0);
    assert.deepEqual(events, ["load"]);
});

test("stop before a promotion microtask cancels its load and autoplay", async (t) => {
    const { engine, events } = fixture(t);
    engine.preload(first, "flac");
    const promoted = latest();
    promoted.finishLoad();
    engine.load(first, true);
    engine.stop();
    await Promise.resolve();
    assert.deepEqual(events, ["stop"]);
    assert.equal(promoted.playCalls, 0);
    assert.equal(promoted.unloadCalls, 1);
});

test("a load listener can synchronously select a paused replacement", (t) => {
    const { engine } = fixture(t);
    engine.on("load", () => engine.load(second, false));
    engine.load(first, true);
    latest().finishLoad();
    assert.equal(latest().playCalls, 0);
    assert.equal(engine.getState().currentSrc, second);
});

test("pause while loading revokes autoplay and later play still works", (t) => {
    const { engine, events } = fixture(t);
    engine.load(first, true);
    engine.pause();
    latest().finishLoad();
    assert.equal(latest().playCalls, 0);
    assert.deepEqual(events, ["load"]);
    engine.play();
    assert.equal(latest().playCalls, 1);
});

test("play while loading and a synchronous load listener start only one sound", (t) => {
    const { engine } = fixture(t);
    engine.load(first, true);
    engine.play();
    assert.equal(latest().playCalls, 0);
    engine.on("load", () => engine.play());
    latest().finishLoad();
    assert.equal(latest().playCalls, 1);
});

test("stop retains the next preload and permits a fresh load of the same URL", async (t) => {
    const { engine, events } = fixture(t);
    engine.load(first, true);
    latest().finishLoad();
    engine.preload(second, "mp3");
    const preloaded = latest();
    preloaded.finishLoad();
    engine.stop();
    engine.load(second, true, "mp3");
    await Promise.resolve();
    assert.equal(preloaded.playCalls, 1);
    engine.stop();
    engine.load(second, false, "mp3");
    assert.equal(latest() === preloaded, false);
    latest().finishLoad();
    assert.deepEqual(events, ["load", "stop", "load", "stop", "load"]);
    assert.equal(latest().playCalls, 0);
});

test("cancelled preload callbacks cannot promote or discard the next preload", (t) => {
    const { engine } = fixture(t);
    engine.preload(first);
    const old = latest();
    engine.preload(second);
    const next = latest();
    old.finishLoad();
    assert.equal(engine.isPreloaded(second), false);
    old.fire("loaderror");
    next.finishLoad();
    assert.equal(engine.isPreloaded(second), true);
    assert.equal(next.unloadCalls, 0);
});

for (const action of ["stop", "replace", "destroy"] as const) {
    test(action + " cancels a pending Android load retry", (t) => {
        android(t);
        const { engine } = fixture(t);
        engine.load(first, true);
        latest().fire("loaderror");
        if (action === "replace") engine.load(second, false);
        else engine[action]();
        const count = StubHowl.instances.length;
        t.mock.timers.tick(5000);
        assert.equal(StubHowl.instances.length, count);
        if (action === "replace")
            assert.equal(engine.getState().currentSrc, second);
    });
}

test("Android retries keep the existing delays, request options and three attempt cap", (t) => {
    android(t);
    const { engine, events } = fixture(t);
    engine.load(first, true, "flac", false, { withCredentials: true });
    const count = StubHowl.instances.length;
    for (const delay of [500, 1000, 1500]) {
        const old = latest();
        old.fire("loaderror");
        t.mock.timers.tick(delay - 1);
        assert.equal(latest() === old, true);
        t.mock.timers.tick(1);
        assert.equal(latest() === old, false);
        assert.equal(latest().options.xhr?.withCredentials, true);
        assert.deepEqual(latest().options.format, ["flac"]);
    }
    latest().fire("loaderror");
    t.mock.timers.tick(5000);
    assert.equal(StubHowl.instances.length, count + 3);
    assert.deepEqual(events, ["loaderror"]);
});

test("a pause cancels delayed play and unlock after a failed start", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { engine } = fixture(t);
    engine.load(first, true);
    const old = latest();
    old.finishLoad();
    old.fire("playerror");
    engine.pause();
    old.fire("unlock");
    t.mock.timers.tick(500);
    assert.equal(old.playCalls, 1);
});

test("stop cancels delayed play and unlock even for a same-URL replay", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { engine } = fixture(t);
    engine.load(first, true);
    const old = latest();
    old.finishLoad();
    old.fire("playerror");
    engine.stop();
    engine.load(first, false);
    old.fire("unlock");
    t.mock.timers.tick(500);
    assert.equal(old.playCalls, 1);
    assert.equal(latest().playCalls, 0);
});

test("switching sources clears the prior seek target and stale end events", (t) => {
    const { engine, events } = fixture(t);
    engine.load(first, true);
    const old = latest();
    old.finishLoad();
    engine.seek(52);
    engine.load(second, true);
    latest().finishLoad();
    latest().fire("play");
    old.fire("end");
    assert.equal(engine.getSeekTarget(), null);
    assert.equal(engine.isCurrentlySeeking(), false);
    assert.equal(engine.getState().isPlaying, true);
    assert.equal(events.includes("end"), false);
});

test("a replacement listener registered during a load cannot consume the old load", (t) => {
    const { engine } = fixture(t);
    let nextLoads = 0;
    const selectNext = () => {
        engine.off("load", selectNext);
        engine.load(second);
        engine.on("load", () => nextLoads++);
    };
    engine.on("load", selectNext);
    engine.load(first);
    latest().finishLoad();
    assert.equal(nextLoads, 0);
    latest().finishLoad();
    assert.equal(nextLoads, 1);
});

test("a seek listener switching tracks cannot orphan the new seek timer", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { engine } = fixture(t);
    engine.load(first);
    latest().finishLoad();
    const switchOnSeek = () => {
        engine.off("seek", switchOnSeek);
        engine.load(second);
        latest().finishLoad();
        engine.seek(8);
    };
    engine.on("seek", switchOnSeek);
    engine.seek(15);
    t.mock.timers.tick(100);
    engine.seek(19);
    t.mock.timers.tick(200);
    assert.equal(engine.getSeekTarget(), 19);
    t.mock.timers.tick(100);
    assert.equal(engine.getSeekTarget(), null);
});

test("an explicit play after stopping starts a fresh sound with the same options", (t) => {
    const { engine } = fixture(t);
    engine.load(first, false, "flac", false, { withCredentials: true });
    const old = latest();
    old.finishLoad();
    engine.stop();
    engine.play();
    assert.equal(latest() === old, false);
    latest().finishLoad();
    assert.equal(latest().options.xhr?.withCredentials, true);
    assert.deepEqual(latest().options.format, ["flac"]);
    assert.equal(latest().playCalls, 1);
});

test("Android WebView streams long-form media over HTML audio and music over Web Audio", (t) => {
    android(t);
    const { engine } = fixture(t);
    engine.load(first);
    assert.equal(latest().options.html5, false);
    engine.preload("/api/podcasts/fixture/stream");
    assert.equal(latest().options.html5, true);
    engine.load("/api/audiobooks/fixture/stream");
    assert.equal(latest().options.html5, true);
    // The content security policy forbids Web Audio to request a saved file.
    engine.load("blob:https://music.example/saved", false, "flac");
    assert.equal(latest().options.html5, true);
    assert.deepEqual(latest().options.format, ["flac"]);
});

for (const kind of ["HTML audio", "Web Audio"] as const) {
    test(`${kind} announces the position to the player before it is left`, async (t) => {
        const { engine } = fixture(t);
        const { HowlerEngineAdapter } =
            await import("../../lib/audio-engine/howlerEngineAdapter");
        const { HybridRuntimeAudioEngine } =
            await import("../../lib/audio-engine");
        const player = new HybridRuntimeAudioEngine({
            howlerEngine: new HowlerEngineAdapter({ engine }),
        });
        const left: number[] = [];
        player.on("positionleave", ({ timeSec }) => left.push(timeSec));
        const play = (src: string) => {
            engine.load(src, true);
            const howl = latest();
            howl.finishLoad();
            if (kind === "HTML audio") howl._sounds[0]._node.currentTime = 110;
            else {
                // A GainNode has no clock.
                Reflect.set(howl._sounds[0], "_node", { gain: {} });
                howl.position = 110;
            }
            left.length = 0;
            assert.equal(engine.getActualCurrentTime(), 110);
        };
        const leaves = {
            load: () => engine.load("https://stream.example/next.flac"),
            reload: () => engine.reload(),
            stop: () => engine.stop(),
            seek: () => engine.seek(10),
        };
        for (const [name, leave] of Object.entries(leaves)) {
            play(`https://stream.example/${name}.flac`);
            leave();
            assert.deepEqual(left, [110], name);
        }
    });
}

test("Web Audio detects a track that is near its end by position", (t) => {
    const { engine } = fixture(t);
    engine.load(first, true);
    latest().finishLoad();
    Reflect.set(latest()._sounds[0], "_node", { gain: {} });
    latest().position = 120;
    assert.equal(engine.hasTrackEnded(), false);
    latest().position = 239.95;
    assert.equal(engine.hasTrackEnded(), true);
});

test("a seek is announced once, not again when Howler acknowledges it late", (t) => {
    const { engine, events } = fixture(t);
    engine.load(first, true);
    latest().finishLoad();
    latest().fire("play");
    events.length = 0;

    engine.seek(20);
    latest()._sounds[0]._node.currentTime = 130;
    latest().fire("seek");
    assert.deepEqual(events, ["seek"]);
});
