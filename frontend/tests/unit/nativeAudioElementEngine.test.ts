import assert from "node:assert/strict";
import test from "node:test";
import {
    NativeAudioElementEngine,
    type NativeAudioElementEngineOptions,
    type NativeAudioElementLike,
    type NativeEngineScheduler,
} from "../../lib/audio-engine/nativeAudioElementEngine";
import { IosStandaloneAudioContextBridge } from "../../lib/audio-engine/iosStandalonePwaBridge";
import {
    NATIVE_ENGINE_END_PAUSE_EPSILON_SEC,
    NATIVE_ENGINE_MAX_AUTOMATIC_RETRIES,
    NATIVE_ENGINE_PLAY_RETRY_DELAYS_MS,
} from "../../lib/audio-engine/nativeAudioElementPolicy";

type ElementListener = (event: unknown) => void;

type PlayBehavior =
    { kind: "resolve" } | { kind: "reject"; name: string; message: string };

class FakeAudioElement implements NativeAudioElementLike {
    currentTime = 0;
    duration = Number.NaN;
    paused = true;
    ended = false;
    muted = false;
    volume = 1;
    preload = "";
    crossOrigin: string | null = null;
    error: { code: number; message?: string } | null = null;

    playCalls = 0;
    pauseCalls = 0;
    srcAssignments = 0;
    playBehavior: PlayBehavior = { kind: "resolve" };

    private srcValue = "";
    private readonly listeners = new Map<string, Set<ElementListener>>();

    get src(): string {
        return this.srcValue;
    }

    // Mirrors the media load algorithm: assigning src synchronously stops
    // the in-progress stream and resets readiness.
    set src(value: string) {
        this.srcAssignments += 1;
        this.srcValue = value;
        this.paused = true;
        this.ended = false;
        this.currentTime = 0;
        this.duration = Number.NaN;
        this.error = null;
    }

    play(): Promise<void> {
        this.playCalls += 1;
        if (this.playBehavior.kind === "reject") {
            const error = new Error(this.playBehavior.message);
            error.name = this.playBehavior.name;
            return Promise.reject(error);
        }
        this.paused = false;
        this.fire("playing");
        return Promise.resolve();
    }

    pause(): void {
        this.pauseCalls += 1;
        if (!this.paused) {
            this.paused = false;
        }
        this.paused = true;
        this.fire("pause");
    }

    removeAttribute(name: string): void {
        if (name === "src") {
            this.srcValue = "";
        }
    }

    load(): void {
        // No-op for the fake; assigning src already resets state.
    }

    addEventListener(type: string, listener: ElementListener): void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
    }

    removeEventListener(type: string, listener: ElementListener): void {
        this.listeners.get(type)?.delete(listener);
    }

    listenerCount(): number {
        let count = 0;
        this.listeners.forEach((set) => {
            count += set.size;
        });
        return count;
    }

    fire(type: string, event: unknown = {}): void {
        this.listeners.get(type)?.forEach((listener) => listener(event));
    }

    fireLoadedMetadata(duration: number): void {
        this.duration = duration;
        this.fire("loadedmetadata");
    }

    fireError(code: number, message?: string): void {
        this.error = { code, message };
        this.fire("error");
    }
}

interface FakeTimer {
    id: number;
    callback: () => void;
    delayMs: number;
    cleared: boolean;
}

class FakeScheduler implements NativeEngineScheduler {
    timers: FakeTimer[] = [];
    tickers: FakeTimer[] = [];
    private nextId = 1;

    setTimer(callback: () => void, delayMs: number): unknown {
        const timer = { id: this.nextId++, callback, delayMs, cleared: false };
        this.timers.push(timer);
        return timer.id;
    }

    clearTimer(id: unknown): void {
        const timer = this.timers.find((entry) => entry.id === id);
        if (timer) {
            timer.cleared = true;
        }
    }

    setTicker(callback: () => void, delayMs: number): unknown {
        const ticker = { id: this.nextId++, callback, delayMs, cleared: false };
        this.tickers.push(ticker);
        return ticker.id;
    }

    clearTicker(id: unknown): void {
        const ticker = this.tickers.find((entry) => entry.id === id);
        if (ticker) {
            ticker.cleared = true;
        }
    }

    firePendingTimer(): void {
        const pending = this.timers.find((timer) => !timer.cleared);
        assert.ok(pending, "expected a pending retry timer");
        pending.cleared = true;
        pending.callback();
    }

    activeTickerCount(): number {
        return this.tickers.filter((ticker) => !ticker.cleared).length;
    }
}

interface GlobalBinding {
    target: "window" | "document";
    type: string;
    handler: (event: unknown) => void;
    removed: boolean;
}

interface Harness {
    engine: NativeAudioElementEngine;
    elements: FakeAudioElement[];
    scheduler: FakeScheduler;
    bindings: GlobalBinding[];
    telemetryEvents: Array<{ event: string; fields: Record<string, unknown> }>;
    events: Array<{ type: string; payload: unknown }>;
    mainElement(): FakeAudioElement;
    setNow(ms: number): void;
}

const createHarness = (
    overrides: Partial<NativeAudioElementEngineOptions> = {},
): Harness => {
    const elements: FakeAudioElement[] = [];
    const scheduler = new FakeScheduler();
    const bindings: GlobalBinding[] = [];
    const telemetryEvents: Array<{
        event: string;
        fields: Record<string, unknown>;
    }> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    let nowMs = 1_000;

    const engine = new NativeAudioElementEngine({
        createElement: () => {
            const element = new FakeAudioElement();
            elements.push(element);
            return element;
        },
        now: () => nowMs,
        scheduler,
        bindGlobalListener: (target, type, handler) => {
            const binding: GlobalBinding = {
                target,
                type,
                handler,
                removed: false,
            };
            bindings.push(binding);
            return () => {
                binding.removed = true;
            };
        },
        isPageHidden: () => false,
        iosBridgeGate: () => false,
        telemetry: (event, fields) => {
            telemetryEvents.push({ event, fields });
        },
        ...overrides,
    });

    const trackedEvents = [
        "load",
        "play",
        "pause",
        "stop",
        "end",
        "seek",
        "timeupdate",
        "loaderror",
        "playerror",
        "buffering",
        "volume",
    ] as const;
    trackedEvents.forEach((type) => {
        engine.on(type, ((payload: unknown) => {
            events.push({ type, payload });
        }) as never);
    });

    return {
        engine,
        elements,
        scheduler,
        bindings,
        telemetryEvents,
        events,
        mainElement: () => {
            assert.ok(elements.length > 0, "expected an element to exist");
            return elements[0];
        },
        setNow: (ms: number) => {
            nowMs = ms;
        },
    };
};

const flushMicrotasks = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
};

const eventTypes = (harness: Harness): string[] =>
    harness.events.map((event) => event.type);

// ---------------------------------------------------------------------------
// Single element, single load path
// ---------------------------------------------------------------------------

test("load creates exactly one element, configures it up front, and sets src directly", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track-1.flac", {
        autoplay: false,
    });
    harness.engine.load("https://stream.example/track-2.flac", {
        autoplay: false,
    });

    assert.equal(harness.elements.length, 1, "one engine-owned element");
    const element = harness.mainElement();
    assert.equal(element.src, "https://stream.example/track-2.flac");
    assert.equal(element.preload, "auto");
    assert.equal(element.crossOrigin, "anonymous");
});

test("load with withCredentials switches crossOrigin to use-credentials", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        withCredentials: true,
    });
    assert.equal(harness.mainElement().crossOrigin, "use-credentials");
});

test("load rejects an empty source URL", () => {
    const harness = createHarness();
    assert.throws(() => harness.engine.load(""), /non-empty source URL/);
});

test("duplicate load of the current source never restarts playback (LT resync regression)", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.mainElement().currentTime = 30;
    const srcAssignmentsBefore = harness.mainElement().srcAssignments;
    const playCallsBefore = harness.mainElement().playCalls;

    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    assert.equal(
        harness.mainElement().srcAssignments,
        srcAssignmentsBefore,
        "no src reassignment for the already-loaded source",
    );
    assert.equal(harness.mainElement().currentTime, 30, "position preserved");
    assert.equal(harness.mainElement().paused, false, "still playing");
    assert.equal(
        harness.mainElement().playCalls,
        playCallsBefore,
        "no redundant play call while playing",
    );
});

test("duplicate load with autoplay resumes a paused current source without reloading", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.engine.pause();
    const srcAssignmentsBefore = harness.mainElement().srcAssignments;

    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    assert.equal(harness.mainElement().srcAssignments, srcAssignmentsBefore);
    assert.equal(harness.mainElement().paused, false, "resumed via play()");
});

test("same-URL load that changes withCredentials reloads so crossOrigin is honored", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: false,
    });
    assert.equal(harness.mainElement().crossOrigin, "anonymous");
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: false,
        withCredentials: true,
    });
    assert.equal(harness.mainElement().crossOrigin, "use-credentials");
});

test("legacy boolean-autoplay load signature is supported", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", true, "flac");
    harness.mainElement().fireLoadedMetadata(180);
    assert.equal(harness.mainElement().playCalls, 1);
});

test("autoplay captured at load time starts playback exactly once after readiness", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    const element = harness.mainElement();
    assert.equal(element.playCalls, 0, "no play before readiness");
    element.fireLoadedMetadata(200);
    assert.equal(element.playCalls, 1);
    assert.ok(eventTypes(harness).includes("play"));
});

test("play() during an in-flight load flips autoplay without a second load (shuffle+next race)", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: false,
    });
    const element = harness.mainElement();
    const srcAssignmentsBefore = element.src;
    harness.engine.play();
    assert.equal(element.playCalls, 0, "no play call before readiness");
    assert.equal(element.src, srcAssignmentsBefore, "no re-load");
    element.fireLoadedMetadata(200);
    assert.equal(element.playCalls, 1, "exactly one play call");
});

test("double-play regression: rapid track spam leaves one element and at most one non-paused stream", async () => {
    const harness = createHarness();
    for (let index = 0; index < 25; index += 1) {
        harness.engine.load(`https://stream.example/track-${index}.flac`, {
            autoplay: true,
        });
        if (index % 3 === 0) {
            harness.engine.play();
        }
        if (index % 5 === 0) {
            harness.mainElement().fireLoadedMetadata(200);
        }
    }
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    // Structural assertion: the engine never created a second playable
    // element, so two audible streams are impossible.
    assert.equal(harness.elements.length, 1);
    const nonPaused = harness.elements.filter((element) => !element.paused);
    assert.ok(nonPaused.length <= 1);
    assert.equal(
        harness.mainElement().src,
        "https://stream.example/track-24.flac",
    );
});

// ---------------------------------------------------------------------------
// Pause / stop / volume
// ---------------------------------------------------------------------------

function loadedNative(autoplay = true) {
    const fixture = createHarness();
    const src = "https://audio.test/sample.mp3";
    fixture.engine.load(src, { autoplay });
    const element = fixture.mainElement();
    element.fireLoadedMetadata(20);
    fixture.events.length = 0;
    return { fixture, engine: fixture.engine, element, src };
}

test("immediate resume beats the pending native pause event", () => {
    const { fixture, engine, element } = loadedNative();
    element.pause = () => {
        element.paused = true;
    };
    engine.pause();
    engine.play();
    element.fire("pause");
    assert.equal(element.playCalls, 2);
    assert.equal(engine.isPlaying(), true);
    assert.equal(eventTypes(fixture).includes("pause"), false);
    assert.equal(fixture.scheduler.activeTickerCount(), 1);
});

test("same-source autoplay can resume before the queued pause", () => {
    const { fixture, engine, element, src } = loadedNative();
    element.pause = () => {
        element.paused = true;
    };
    engine.pause();
    engine.load(src, { autoplay: true, startTimeSec: 4 });
    element.fire("pause");
    assert.equal(element.srcAssignments, 1);
    assert.equal(element.currentTime, 4);
    assert.equal(engine.isPlaying(), true);
    assert.equal(eventTypes(fixture).includes("pause"), false);
});

test("recovery while a user pause is pending preserves the paused position", () => {
    const { engine, element } = loadedNative();
    element.currentTime = 7;
    element.pause = () => {
        element.paused = true;
    };
    engine.pause();
    element.fireError(2, "network");
    element.fireLoadedMetadata(20);
    assert.equal(element.srcAssignments, 2);
    assert.equal(element.currentTime, 7);
    assert.equal(element.paused, true);
    assert.equal(element.playCalls, 1);
});

test("user playback after a platform pause can resume before the event", () => {
    for (const action of ["play", "load"]) {
        const { engine, element, src } = loadedNative();
        element.paused = true;
        if (action === "play") engine.play();
        else engine.load(src, { autoplay: true });
        element.fire("pause");
        assert.equal(engine.isPlaying(), true, action);
        assert.equal(element.playCalls, 2, action);
        assert.equal(element.srcAssignments, 1);
    }
});

test("a new pause can stop a platform resume before its playing event", () => {
    const { fixture, engine, element } = loadedNative();
    engine.pause();
    element.paused = false;
    engine.pause();
    element.fire("playing");
    assert.equal(element.pauseCalls, 2);
    assert.equal(element.paused, true);
    assert.equal(eventTypes(fixture).includes("play"), false);
});

test("recovery honors a pending manual resume after a settled pause", () => {
    for (const action of ["play", "load"]) {
        for (const code of [2, 4]) {
            const { fixture, engine, element, src } = loadedNative();
            element.currentTime = 7;
            engine.pause();
            fixture.setNow(code === 2 ? 2000 : 64000);
            const play = element.play.bind(element);
            element.play = async () => {
                element.paused = false;
            };
            if (action === "play") engine.play();
            else engine.load(src, { autoplay: true });
            element.fireError(code);
            element.play = play;
            element.fireLoadedMetadata(20);
            assert.equal(element.srcAssignments, 2);
            assert.equal(element.currentTime, 7);
            assert.equal(engine.isPlaying(), true, action);
        }
    }
});

test("recovery without a fresh resume respects both user and platform pauses", () => {
    for (const pause of ["user", "platform"]) {
        const { fixture, engine, element } = loadedNative();
        if (pause === "user") engine.pause();
        else element.pause();
        fixture.setNow(64000);
        element.fireError(4);
        element.fireLoadedMetadata(20);
        assert.equal(element.srcAssignments, 2);
        assert.equal(element.playCalls, 1);
        assert.equal(engine.isPlaying(), false, pause);
    }
});

test("a load retry cannot replace recovered audio after metadata arrives", () => {
    const fixture = createHarness();
    fixture.engine.load("https://audio.test/audio", { autoplay: true });
    const element = fixture.mainElement();
    element.play = async () => {
        element.paused = false;
    };
    element.fireError(2);
    element.fireLoadedMetadata(20);
    const pending = fixture.scheduler.timers.find((timer) => !timer.cleared);
    pending?.callback();
    assert.equal(element.srcAssignments, 1);
    assert.equal(element.paused, false);
});

test("pause before the queued playing event stops a resumed element", () => {
    const { fixture, engine, element } = loadedNative(false);
    element.play = async () => {
        element.paused = false;
    };
    engine.play();
    engine.pause();
    element.fire("playing");
    assert.equal(element.paused, true);
    assert.equal(eventTypes(fixture).includes("play"), false);
    assert.equal(fixture.scheduler.activeTickerCount(), 0);
});

test("a delayed pause after a platform resume cannot turn playback off", () => {
    const { fixture, element } = loadedNative();
    element.fire("pause");
    assert.equal(eventTypes(fixture).includes("pause"), false);
    assert.equal(fixture.scheduler.activeTickerCount(), 1);
});

async function beginBlockedRetry(
    via: "timer" | "pointerdown" | "focus" | "visibilitychange",
) {
    const { fixture, element, engine } = loadedNative(false);
    element.playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "blocked",
    };
    engine.play();
    await flushMicrotasks();
    const retry = Promise.withResolvers<void>();
    const play = element.play.bind(element);
    element.play = () => retry.promise;
    if (via === "timer") fixture.scheduler.firePendingTimer();
    else {
        const binding = fixture.bindings.find(
            (b) => !b.removed && b.type === via,
        );
        assert.ok(binding);
        binding.handler({});
    }
    element.play = play;
    element.playBehavior = { kind: "resolve" };
    fixture.events.length = 0;
    return { engine, element, fixture, retry };
}

test("pausing during a pending retry disarms even a delayed rejection", async () => {
    for (const trigger of [
        "timer",
        "pointerdown",
        "focus",
        "visibilitychange",
    ] as const) {
        const { engine, retry, fixture } = await beginBlockedRetry(trigger);
        engine.pause();
        retry.reject(new DOMException("blocked", "NotAllowedError"));
        await flushMicrotasks();
        assert.equal(eventTypes(fixture).includes("playerror"), false, trigger);
        assert.equal(
            fixture.bindings.some((b) => !b.removed && b.type !== "pageshow"),
            false,
        );
        assert.equal(
            fixture.scheduler.timers.some((timer) => !timer.cleared),
            false,
        );
    }
});

test("network recovery keeps a pending browser retry playing", async () => {
    const { engine, element, retry } = await beginBlockedRetry("timer");
    element.currentTime = 8;
    element.fireError(2);
    element.fireLoadedMetadata(20);
    retry.resolve();
    await flushMicrotasks();
    assert.equal(engine.isPlaying(), true);
    assert.equal(element.currentTime, 8);
    assert.equal(element.srcAssignments, 2);
});

test("late play failures cannot override pause, stop or another start", async () => {
    for (const action of ["pause", "stop", "play"] as const) {
        const { fixture, engine, element } = loadedNative(false);
        const pending = Promise.withResolvers<void>();
        const play = element.play.bind(element);
        element.play = () => pending.promise;
        engine.play();
        element.play = play;
        engine[action]();
        pending.reject(new DOMException("blocked", "NotAllowedError"));
        await Promise.resolve();
        assert.equal(eventTypes(fixture).includes("playerror"), false, action);
        assert.equal(
            fixture.bindings.some((b) => !b.removed && b.target === "document"),
            false,
        );
        assert.equal(
            fixture.scheduler.timers.some((timer) => !timer.cleared),
            false,
        );
        assert.equal(engine.isPlaying(), action === "play");
    }
});

test("pause during load suppresses the captured autoplay", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.engine.pause();
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(harness.mainElement().playCalls, 0);
});

test("stop halts the element, resets position, and emits stop", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.mainElement().currentTime = 42;
    harness.engine.stop();
    assert.equal(harness.mainElement().paused, true);
    assert.equal(harness.mainElement().currentTime, 0);
    assert.ok(eventTypes(harness).includes("stop"));
});

test("volume and mute apply to the element and volume changes are emitted", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac");
    harness.engine.setVolume(0.4);
    assert.equal(harness.mainElement().volume, 0.4);
    harness.engine.setMuted(true);
    assert.equal(harness.mainElement().muted, true);
    const volumeEvents = harness.events.filter(
        (event) => event.type === "volume",
    );
    assert.equal(volumeEvents.length, 1);
    assert.deepEqual(volumeEvents[0].payload, { volume: 0.4 });
});

test("volume changed while muted is applied on the element so unmute uses the fresh volume", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac");
    harness.engine.setMuted(true);
    harness.engine.setVolume(0.7);
    harness.engine.setMuted(false);
    assert.equal(harness.mainElement().muted, false);
    assert.equal(harness.mainElement().volume, 0.7);
});

// ---------------------------------------------------------------------------
// Seek — queued before readiness (podcast/audiobook resume), marks after
// ---------------------------------------------------------------------------

test("seek before readiness is queued and applied on loadedmetadata", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/episode.mp3", {
        autoplay: false,
    });
    harness.engine.seek(1_800);
    assert.equal(
        harness.mainElement().currentTime,
        0,
        "seek not applied before readiness",
    );
    assert.equal(harness.engine.isCurrentlySeeking(), true);
    assert.equal(harness.engine.getSeekTarget(), 1_800);

    harness.mainElement().fireLoadedMetadata(3_600);
    assert.equal(harness.mainElement().currentTime, 1_800);
});

test("startTimeSec load option resumes at position via the same queued-seek path", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/audiobook.m4b", {
        autoplay: true,
        startTimeSec: 900,
    });
    harness.mainElement().fireLoadedMetadata(7_200);
    assert.equal(harness.mainElement().currentTime, 900);
    assert.equal(harness.mainElement().playCalls, 1);
});

test("stale timeupdate positions are suppressed during the seek mark, then flow again", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(300);
    harness.events.length = 0;

    harness.setNow(2_000);
    harness.engine.seek(120);
    harness.mainElement().currentTime = 4; // stale pipeline position
    harness.setNow(2_050);
    harness.mainElement().fire("timeupdate");
    assert.equal(
        harness.events.filter((event) => event.type === "timeupdate").length,
        0,
        "stale position suppressed",
    );

    harness.mainElement().currentTime = 120.5;
    harness.setNow(2_100);
    harness.mainElement().fire("timeupdate");
    const updates = harness.events.filter(
        (event) => event.type === "timeupdate",
    );
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].payload, { timeSec: 120.5 });
});

// ---------------------------------------------------------------------------
// End detection — native ended only
// ---------------------------------------------------------------------------

test("end-adjacent pause with the ended flag waits for ended without emitting pause", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    const element = harness.mainElement();
    element.fireLoadedMetadata(200);
    harness.events.length = 0;

    element.paused = true;
    element.ended = true;
    element.fire("pause");
    assert.equal(eventTypes(harness).includes("pause"), false);

    element.fire("ended");
    assert.equal(
        harness.events.filter((event) => event.type === "end").length,
        1,
    );
});

test("pause within the end-of-stream epsilon does not emit pause", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    const element = harness.mainElement();
    element.fireLoadedMetadata(200);
    harness.events.length = 0;

    element.paused = true;
    element.currentTime = 200 - NATIVE_ENGINE_END_PAUSE_EPSILON_SEC / 2;
    element.fire("pause");

    assert.equal(eventTypes(harness).includes("pause"), false);
});

test("pause with an infinite duration still emits pause", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/live.flac", {
        autoplay: true,
    });
    const element = harness.mainElement();
    element.fireLoadedMetadata(Number.POSITIVE_INFINITY);
    harness.events.length = 0;

    element.paused = true;
    element.currentTime = 3_600;
    element.fire("pause");

    assert.equal(
        harness.events.filter((event) => event.type === "pause").length,
        1,
    );
});

test("native ended event emits end exactly once and stops the ticker", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(harness.scheduler.activeTickerCount(), 1);

    harness.mainElement().ended = true;
    harness.mainElement().fire("ended");
    harness.mainElement().fire("ended");
    assert.equal(
        harness.events.filter((event) => event.type === "end").length,
        1,
    );
    assert.equal(harness.scheduler.activeTickerCount(), 0);
    assert.equal(harness.engine.hasTrackEnded(), true);
});

test("notifyTrackEnded emits while playing, re-emits after end, and no-ops without a source", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.engine.notifyTrackEnded();
    assert.equal(
        harness.events.filter((event) => event.type === "end").length,
        1,
    );
    harness.engine.notifyTrackEnded();
    assert.equal(
        harness.events.filter((event) => event.type === "end").length,
        2,
    );

    const unloadedHarness = createHarness();
    unloadedHarness.engine.notifyTrackEnded();
    assert.equal(
        unloadedHarness.events.filter((event) => event.type === "end").length,
        0,
    );
});

// ---------------------------------------------------------------------------
// Errors, retries, and recovery
// ---------------------------------------------------------------------------

test("a native retry reports the attempt without the source address", () => {
    const harness = createHarness();
    harness.engine.load("https://audio.test/fixture?marker=private-fixture");
    harness.mainElement().fireError(2, "network");
    harness.scheduler.firePendingTimer();
    assert.deepEqual(harness.telemetryEvents.at(-1), {
        event: "load_retry_applied",
        fields: { attempt: 1 },
    });
    assert.equal(harness.mainElement().srcAssignments, 2);
});

test("native media errors keep the code and retry meaning without browser details", () => {
    for (const [reason, label] of [
        ["private-fixture", "MEDIA_ERR_SRC_NOT_SUPPORTED"],
        [
            "network private-fixture",
            "MEDIA_ERR_SRC_NOT_SUPPORTED: network error",
        ],
        [
            "503 private-fixture",
            "MEDIA_ERR_SRC_NOT_SUPPORTED: temporarily unavailable",
        ],
    ]) {
        const harness = createHarness();
        harness.engine.load("https://audio.test/fixture");
        harness.mainElement().fireError(4, reason);
        const failure = harness.events.find((e) => e.type === "loaderror")
            ?.payload as { error: Error; code: string };
        assert.equal(failure.code, "4");
        assert.equal(failure.error.message, label);
    }
});

test("unexpected play rejections expose only a stable error category", async () => {
    const harness = createHarness();
    harness.engine.load("https://audio.test/fixture", { autoplay: true });
    const element = harness.mainElement();
    element.playBehavior = {
        kind: "reject",
        name: "private-name",
        message: "private-fixture",
    };
    element.fireLoadedMetadata(12);
    await Promise.resolve();
    const failure = harness.events.find((e) => e.type === "playerror")
        ?.payload as { error: Error; code: string };
    assert.equal(failure.error.message, "Playback request failed");
    assert.equal(failure.code, "UnknownError");
    assert.deepEqual(harness.telemetryEvents.at(-1), {
        event: "playback_error",
        fields: { code: "UnknownError", classification: "play_rejected" },
    });
});

test("a failed listener cannot forward its exception to the console", (t) => {
    const log = t.mock.method(console, "error", () => {});
    const harness = createHarness();
    harness.engine.on("load", () => {
        throw new Error("private-fixture");
    });
    harness.engine.load("https://audio.test/fixture", { autoplay: true });
    harness.mainElement().fireLoadedMetadata(12);
    assert.equal(harness.mainElement().playCalls, 1);
    assert.deepEqual(
        log.mock.calls.map((c) => c.arguments.slice(1)),
        [[{ event: "load" }]],
    );
});

test("transient network load error retries via timer and recovers", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireError(2, "network hiccup");
    assert.equal(harness.telemetryEvents[0]?.event, "recovery_attempt");

    harness.scheduler.firePendingTimer();
    assert.equal(
        harness.mainElement().src,
        "https://stream.example/track.flac",
        "retry re-applies the same source",
    );
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(harness.mainElement().playCalls, 1);
});

function pauseDuringNetworkBackoff() {
    const fixture = createHarness();
    fixture.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    fixture.mainElement().fireError(2, "network");
    fixture.engine.pause();
    return fixture;
}

test("pause lets a pending source retry finish without starting playback", () => {
    const fixture = pauseDuringNetworkBackoff();
    const element = fixture.mainElement();
    fixture.scheduler.firePendingTimer();
    assert.equal(element.srcAssignments, 2);
    element.fireLoadedMetadata(200);
    assert.equal(element.playCalls, 0);
    assert.equal(eventTypes(fixture).includes("load"), true);
    fixture.engine.play();
    assert.equal(element.playCalls, 1);
});

test("resume before a source retry waits for metadata and plays once", () => {
    const fixture = pauseDuringNetworkBackoff();
    const element = fixture.mainElement();
    fixture.engine.play();
    fixture.scheduler.firePendingTimer();
    assert.equal(element.srcAssignments, 2);
    assert.equal(element.playCalls, 0);
    element.fireLoadedMetadata(200);
    assert.equal(element.playCalls, 1);
});

test("stop after pause retires the pending source retry", () => {
    const fixture = pauseDuringNetworkBackoff();
    fixture.engine.stop();
    assert.equal(
        fixture.scheduler.timers.some((timer) => !timer.cleared),
        false,
    );
    assert.equal(fixture.mainElement().playCalls, 0);
});

test("retries exhaust into a loaderror with the MEDIA_ERR code as a string", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    for (
        let attempt = 0;
        attempt <= NATIVE_ENGINE_MAX_AUTOMATIC_RETRIES;
        attempt += 1
    ) {
        harness.mainElement().fireError(2, "network down");
    }
    const loadErrors = harness.events.filter(
        (event) => event.type === "loaderror",
    );
    assert.equal(loadErrors.length, 1);
    const payload = loadErrors[0].payload as {
        error: Error;
        code?: string;
        recoverable?: boolean;
    };
    assert.equal(payload.code, "2");
    assert.ok(payload.error.message.includes("MEDIA_ERR_NETWORK"));
    assert.equal(payload.recoverable, false);
});

test("background network error surfaces a recoverable playerror and preserves the element", () => {
    const harness = createHarness({ isPageHidden: () => true });
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.mainElement().fireError(2, "session reclaimed");

    const playErrors = harness.events.filter(
        (event) => event.type === "playerror",
    );
    assert.equal(playErrors.length, 1);
    const payload = playErrors[0].payload as {
        error: Error;
        code?: string;
        recoverable?: boolean;
    };
    assert.equal(payload.code, "2");
    assert.ok(payload.error.message.includes("MEDIA_ERR_NETWORK"));
    assert.equal(payload.recoverable, true);
    assert.equal(
        harness.mainElement().src,
        "https://stream.example/track.flac",
        "media preserved for foreground recovery",
    );
});

test("mid-playback transient error recovers by reloading at position and resuming playback", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.mainElement().currentTime = 88;
    harness.mainElement().fireError(3, "decode glitch mid-playback");

    // The engine re-applies the load immediately (no dangling timer)…
    assert.equal(
        harness.scheduler.timers.filter((timer) => !timer.cleared).length,
        0,
    );
    assert.equal(
        harness.mainElement().src,
        "https://stream.example/track.flac",
    );
    // …and readiness resumes at the position where the error hit.
    const playCallsBefore = harness.mainElement().playCalls;
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(harness.mainElement().currentTime, 88);
    assert.equal(harness.mainElement().playCalls, playCallsBefore + 1);
});

test("play() after an error state reloads from the stored source at the current position", () => {
    const harness = createHarness({ isPageHidden: () => true });
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.mainElement().currentTime = 63;
    harness.mainElement().fireError(2, "session reclaimed");

    const playCallsBeforeRecovery = harness.mainElement().playCalls;
    harness.engine.play();
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(
        harness.mainElement().currentTime,
        63,
        "resume position restored by queued seek",
    );
    assert.equal(harness.mainElement().playCalls, playCallsBeforeRecovery + 1);
});

// ---------------------------------------------------------------------------
// Autoplay policy — NotAllowedError and the single gesture retry
// ---------------------------------------------------------------------------

test("NotAllowedError emits playerror and retries exactly once on the next gesture", async () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "user gesture required",
    };
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    const playErrors = harness.events.filter(
        (event) => event.type === "playerror",
    );
    assert.equal(playErrors.length, 1);
    const gestureBindings = harness.bindings.filter(
        (binding) => binding.target === "document" && !binding.removed,
    );
    assert.ok(gestureBindings.length > 0, "gesture retry armed");

    harness.mainElement().playBehavior = { kind: "resolve" };
    gestureBindings[0].handler({});
    await flushMicrotasks();
    assert.equal(harness.mainElement().playCalls, 2);
    assert.ok(
        harness.bindings
            .filter((binding) => binding.target === "document")
            .every((binding) => binding.removed),
        "gesture retry disarmed after firing",
    );
});

test("NotAllowedError schedules a bounded timer retry through the normal play path", async () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "blocked",
    };
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    const [retry] = harness.scheduler.timers.filter((timer) => !timer.cleared);
    assert.ok(retry);
    assert.equal(retry.delayMs, NATIVE_ENGINE_PLAY_RETRY_DELAYS_MS[0]);

    harness.mainElement().playBehavior = { kind: "resolve" };
    harness.scheduler.firePendingTimer();
    await flushMicrotasks();
    assert.equal(harness.mainElement().playCalls, 2);
    assert.deepEqual(
        harness.telemetryEvents.find(
            (entry) => entry.event === "playback_retry_fired",
        )?.fields,
        { via: "timer" },
    );
});

// ---------------------------------------------------------------------------
// Reload
// ---------------------------------------------------------------------------

test("reload() rebuilds from the stored source without autoplay (orchestrator restores position)", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.events.length = 0;

    harness.engine.reload();
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(harness.mainElement().playCalls, 1, "no autoplay on reload");
    assert.ok(eventTypes(harness).includes("load"));
});

// ---------------------------------------------------------------------------
// Preload — one muted, never-audible buffer element
// ---------------------------------------------------------------------------

test("preload uses a single muted buffer element that never plays", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track-1.flac", {
        autoplay: true,
    });
    harness.engine.preload("https://stream.example/track-2.flac", {
        format: "flac",
    });
    harness.engine.preload("https://stream.example/track-3.flac", {
        format: "flac",
    });

    assert.equal(harness.elements.length, 2, "main + one preload buffer");
    const buffer = harness.elements[1];
    assert.equal(buffer.muted, true);
    assert.equal(buffer.volume, 0);
    assert.equal(buffer.playCalls, 0);
    assert.equal(buffer.src, "https://stream.example/track-3.flac");
});

test("preload skips the currently loaded source", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track-1.flac");
    harness.engine.preload("https://stream.example/track-1.flac");
    assert.equal(harness.elements.length, 1, "no buffer element created");
});

// ---------------------------------------------------------------------------
// iOS standalone bridge gating
// ---------------------------------------------------------------------------

test("iOS bridge is established lazily on play only when the gate passes", () => {
    let created = 0;
    const bridge = new IosStandaloneAudioContextBridge(() => {
        created += 1;
        return {
            state: "running" as AudioContextState,
            destination: {} as AudioDestinationNode,
            createMediaElementSource: () => ({ connect: () => undefined }),
            resume: () => Promise.resolve(),
            close: () => Promise.resolve(),
        };
    });
    const harness = createHarness({
        iosBridgeGate: () => true,
        iosBridge: bridge,
    });
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: false,
    });
    harness.mainElement().fireLoadedMetadata(200);
    assert.equal(created, 0, "no bridge before a play call");
    harness.engine.play();
    assert.equal(created, 1);
    assert.equal(bridge.isActive(), true);
});

test("no AudioContext bridge on the default (non-iOS-standalone) path", () => {
    let created = 0;
    const bridge = new IosStandaloneAudioContextBridge(() => {
        created += 1;
        return null;
    });
    const harness = createHarness({
        iosBridgeGate: () => false,
        iosBridge: bridge,
    });
    harness.engine.load("https://stream.example/hires-24-192.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.engine.play();
    assert.equal(created, 0, "bare element pipeline for hi-res");
});

// ---------------------------------------------------------------------------
// BFCache page restore
// ---------------------------------------------------------------------------

test("pageshow with persisted=true resyncs a stale playing state", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.events.length = 0;

    // Simulate a BFCache restore where the element is actually paused.
    harness.mainElement().paused = true;
    const pageShow = harness.bindings.find(
        (binding) => binding.target === "window" && binding.type === "pageshow",
    );
    assert.ok(pageShow, "pageshow listener bound");
    pageShow.handler({ persisted: true });
    assert.ok(eventTypes(harness).includes("pause"));
});

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

test("playback start latency is reported through the telemetry sink", () => {
    const harness = createHarness();
    harness.setNow(1_000);
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.setNow(1_450);
    harness.mainElement().fireLoadedMetadata(200);
    const latency = harness.telemetryEvents.find(
        (entry) => entry.event === "playback_start_latency",
    );
    assert.ok(latency);
    assert.equal(latency.fields.latencyMs, 450);
});

// ---------------------------------------------------------------------------
// Destroy
// ---------------------------------------------------------------------------

test("destroy releases elements, timers, and global listeners", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().fireLoadedMetadata(200);
    harness.engine.preload("https://stream.example/next.flac");

    harness.engine.destroy();
    assert.equal(harness.scheduler.activeTickerCount(), 0);
    assert.ok(
        harness.bindings.every((binding) => binding.removed),
        "all global listeners removed",
    );
    assert.equal(harness.mainElement().listenerCount(), 0);
    assert.equal(harness.mainElement().src, "");
    assert.equal(harness.engine.isPlaying(), false);
});

test("NotAllowedError in a hidden tab retries automatically when the page becomes visible", async () => {
    let hidden = true;
    const harness = createHarness({ isPageHidden: () => hidden });
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "background tab autoplay blocked",
    };
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    const visibilityBindings = harness.bindings.filter(
        (binding) =>
            binding.target === "document" &&
            binding.type === "visibilitychange" &&
            !binding.removed,
    );
    assert.equal(visibilityBindings.length, 1, "visibility retry armed");
    const focusBindings = harness.bindings.filter(
        (binding) =>
            binding.target === "window" &&
            binding.type === "focus" &&
            !binding.removed,
    );
    assert.equal(focusBindings.length, 1, "focus retry armed");

    // A visibility event while still hidden must not retry.
    visibilityBindings[0].handler({});
    await flushMicrotasks();
    assert.equal(harness.mainElement().playCalls, 1);

    // Tab returns to the foreground: exactly one automatic retry.
    hidden = false;
    harness.mainElement().playBehavior = { kind: "resolve" };
    visibilityBindings[0].handler({});
    await flushMicrotasks();
    assert.equal(harness.mainElement().playCalls, 2);
    assert.ok(
        harness.bindings
            .filter(
                (binding) =>
                    binding.type === "visibilitychange" ||
                    binding.type === "focus",
            )
            .every((binding) => binding.removed),
        "visibility and focus retries disarmed together after firing",
    );
    assert.deepEqual(
        harness.telemetryEvents.find(
            (entry) =>
                entry.event === "playback_retry_fired" &&
                entry.fields.via === "visibility",
        )?.fields,
        { via: "visibility" },
    );
});

test("NotAllowedError in a visible unfocused window retries on focus and first event wins", async () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "user gesture required",
    };
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    const visibilityBinding = harness.bindings.find(
        (binding) =>
            binding.target === "document" &&
            binding.type === "visibilitychange" &&
            !binding.removed,
    );
    const focusBinding = harness.bindings.find(
        (binding) =>
            binding.target === "window" &&
            binding.type === "focus" &&
            !binding.removed,
    );
    assert.ok(visibilityBinding, "visibility retry armed while visible");
    assert.ok(focusBinding, "focus retry armed while visible");

    harness.mainElement().playBehavior = { kind: "resolve" };
    focusBinding.handler({});
    await flushMicrotasks();
    assert.equal(harness.mainElement().playCalls, 2, "focus retries once");
    assert.equal(visibilityBinding.removed, true);
    assert.equal(focusBinding.removed, true);

    visibilityBinding.handler({});
    await flushMicrotasks();
    assert.equal(
        harness.mainElement().playCalls,
        2,
        "stale second listener cannot retry again",
    );
    assert.deepEqual(
        harness.telemetryEvents.find(
            (entry) =>
                entry.event === "playback_retry_fired" &&
                entry.fields.via === "focus",
        )?.fields,
        { via: "focus" },
    );
});

test("user pause and a new load disarm blocked-start listeners and clear timer retries", async () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track-1.flac", {
        autoplay: true,
    });
    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "blocked",
    };
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    harness.engine.pause();
    assert.ok(
        harness.bindings
            .filter(
                (binding) =>
                    binding.type === "visibilitychange" ||
                    binding.type === "focus",
            )
            .every((binding) => binding.removed),
        "pause removes focus and visibility listeners",
    );
    assert.equal(
        harness.scheduler.timers.filter((timer) => !timer.cleared).length,
        0,
        "pause clears the retry timer",
    );

    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "blocked again",
    };
    harness.engine.play();
    await flushMicrotasks();
    harness.engine.load("https://stream.example/track-2.flac", {
        autoplay: false,
    });
    assert.ok(
        harness.bindings
            .filter(
                (binding) =>
                    binding.type === "visibilitychange" ||
                    binding.type === "focus",
            )
            .every((binding) => binding.removed),
        "new load removes focus and visibility listeners",
    );
    assert.equal(
        harness.scheduler.timers.filter((timer) => !timer.cleared).length,
        0,
        "new load clears the retry timer",
    );
});

test("destroy removes both blocked-start listeners and its retry timer", async () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/track.flac", {
        autoplay: true,
    });
    harness.mainElement().playBehavior = {
        kind: "reject",
        name: "NotAllowedError",
        message: "blocked",
    };
    harness.mainElement().fireLoadedMetadata(200);
    await flushMicrotasks();

    harness.engine.destroy();

    assert.ok(harness.bindings.every((binding) => binding.removed));
    assert.equal(
        harness.scheduler.timers.filter((timer) => !timer.cleared).length,
        0,
    );
});

test("the position is announced before load, reload, stop and seek leave it", () => {
    const harness = createHarness();
    const element = () => harness.mainElement();
    const left: number[] = [];
    harness.engine.on("positionleave", ({ timeSec }) => {
        assert.equal(element().currentTime, timeSec);
        left.push(timeSec);
    });
    const play = (url: string) => {
        harness.engine.load(url, { autoplay: true });
        element().duration = 200;
        element().fire("loadedmetadata");
        left.length = 0;
    };

    const leaves = {
        load: () => harness.engine.load("https://stream.example/next.flac"),
        reload: () => harness.engine.reload(),
        stop: () => harness.engine.stop(),
        seek: () => harness.engine.seek(10),
    };
    for (const [name, leave] of Object.entries(leaves)) {
        play(`https://stream.example/${name}.flac`);
        element().currentTime = 110;
        leave();
        assert.equal(left[0], 110, name);
        assert.notEqual(element().currentTime, 110, name);
    }
});

test("an autoplay load announces the load before playback starts", () => {
    const harness = createHarness();
    harness.engine.load("https://stream.example/auto.flac", { autoplay: true });
    harness.mainElement().duration = 200;
    harness.mainElement().fire("loadedmetadata");
    harness.mainElement().fire("playing");
    const types = eventTypes(harness);
    assert.ok(types.includes("load"));
    assert.ok(types.lastIndexOf("play") > types.indexOf("load"));
});
