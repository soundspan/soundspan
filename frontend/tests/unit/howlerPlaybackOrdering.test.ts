import assert from "node:assert/strict";
import test, { after, before, type TestContext } from "node:test";

// Run Howler's actual HTML audio queue against a deterministic media element.
// Install the browser surface before importing Howler for capability detection.
class BrowserAudio extends EventTarget {
    static readonly instances: BrowserAudio[] = [];
    readyState = 4;
    duration = 10;
    currentTime = 0;
    ended = false;
    paused = true;
    oncanplaythrough = null;
    muted = false;
    volume = 1;
    src = "";
    start = Promise.resolve();

    constructor() {
        super();
        BrowserAudio.instances.push(this);
    }
    canPlayType() {
        return "probably";
    }
    pause() {
        this.paused = true;
    }
    play() {
        this.paused = false;
        return this.start;
    }
    removeAttribute() {}
    load() {
        if (!this.src.startsWith("https://stream.example/")) return;
        setTimeout(() => {
            this.dispatchEvent(new Event("canplaythrough"));
            this.dispatchEvent(new Event("canplay"));
        }, 1);
    }
}

const browser = {
    Audio: BrowserAudio,
    HTMLMediaElement: BrowserAudio,
    document: new EventTarget(),
    window: Object.assign(new EventTarget(), {
        Audio: BrowserAudio,
        navigator: { platform: "Linux", userAgent: "Test", appVersion: "Test" },
        location: { protocol: "https:", href: "https://stream.example/" },
    }),
};
const originals = Object.keys(browser).map((key) => ({
    key,
    descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
}));
let HowlerEngine: (typeof import("../../lib/howler-engine"))["HowlerEngine"];

before(async () => {
    for (const [key, value] of Object.entries(browser)) {
        Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    ({ HowlerEngine } = await import("../../lib/howler-engine"));
});
after(() => {
    for (const { key, descriptor } of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function settle(t: TestContext) {
    // Complete the media promise, Howler callback and follow-up event.
    for (let turn = 0; turn < 4; turn++) {
        await Promise.resolve();
        t.mock.timers.tick(1);
    }
}

async function load(t: TestContext, autoplay = false) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const engine = new HowlerEngine();
    t.after(() => engine.destroy());
    const url = "https://stream.example/one.mp3";
    const events: string[] = [];
    for (const name of ["load", "play", "pause", "stop", "playerror"] as const)
        engine.on(name, () => events.push(name));
    engine.load(url, autoplay);
    await settle(t);
    const audio = BrowserAudio.instances.findLast((item) => item.src === url);
    assert.ok(audio);
    assert.deepEqual(events, autoplay ? ["load", "play"] : ["load"]);
    return { engine, audio, events };
}

test("pause wins even if the browser confirms playback later", async (t) => {
    const { engine, audio, events } = await load(t);
    const pending = Promise.withResolvers<void>();
    audio.start = pending.promise;
    engine.play();
    engine.pause();
    pending.resolve();
    await settle(t);
    assert.equal(audio.paused, true);
    assert.equal(engine.isPlaying(), false);
    assert.equal(engine.getState().isPlaying, false);
    assert.equal(events.includes("play"), false);
});

test("a queued pause does not supersede an immediate resume", async (t) => {
    const { engine, audio } = await load(t, true);
    engine.pause();
    engine.play();
    await settle(t);
    assert.equal(audio.paused, false);
    assert.equal(engine.isPlaying(), true);
    assert.equal(engine.getState().isPlaying, true);
});
