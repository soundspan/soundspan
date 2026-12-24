import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";

// The media double extends Node's EventTarget, which rejects happy-dom events.
const NodeEvent = globalThis.Event;

/** A media element whose network and clock are driven by the test. */
export class ControlledMedia extends EventTarget {
    static readonly all: ControlledMedia[] = [];
    static readonly NodeEvent = NodeEvent;
    readyState = 4;
    duration = Number.NaN;
    currentTime = 0;
    paused = true;
    ended = false;
    muted = false;
    volume = 1;
    preload = "";
    crossOrigin: string | null = null;
    error = null;
    oncanplaythrough = null;
    private source = "";

    constructor() {
        super();
        ControlledMedia.all.push(this);
    }
    get src() {
        return this.source;
    }
    set src(value: string) {
        this.source = value;
        this.currentTime = 0;
        this.paused = true;
    }
    canPlayType() {
        return "probably";
    }
    load() {}
    removeAttribute() {
        this.source = "";
    }
    setAttribute() {}
    pause() {
        this.paused = true;
        this.dispatchEvent(new NodeEvent("pause"));
    }
    async play() {
        this.paused = false;
        this.dispatchEvent(new NodeEvent("playing"));
    }
    /** Deliver the readiness events that each engine waits for. */
    finishLoading(duration = 200) {
        this.duration = duration;
        for (const name of ["loadedmetadata", "canplay", "canplaythrough"])
            this.dispatchEvent(new NodeEvent(name));
    }
}

const streamUrl = (id: string) => `https://stream.example/${id}.mp3`;
export const answers: Record<string, unknown> = {
    captureSession: () => () => true,
    getStreamUrl: streamUrl,
};
/** Every other endpoint answers with nothing. */
const api = new Proxy(answers, {
    get: (target, name: string) => target[name] ?? (async () => null),
});

export function installBrowser(engine: "native" | "howler") {
    GlobalRegistrator.register({ url: "http://localhost/" });
    const createDomElement = document.createElement.bind(document);
    Object.assign(document, {
        createElement: (name: string) =>
            name === "audio" ? new ControlledMedia() : createDomElement(name),
    });
    const globals = {
        Audio: ControlledMedia,
        HTMLMediaElement: ControlledMedia,
        IS_REACT_ACT_ENVIRONMENT: true,
    };
    Object.assign(globalThis, globals);
    Object.assign(window, globals, {
        __SOUNDSPAN_RUNTIME_CONFIG__: { STREAMING_ENGINE_MODE: engine },
    });
    mock.module("@/lib/api", { exports: { api } });
    mock.module("@/lib/auth-context", {
        exports: { useAuth: () => ({ isAuthenticated: false, user: null }) },
    });
}

function song(id: string) {
    return {
        id,
        title: id,
        duration: 200,
        artist: { name: "Artist" },
        album: { title: "Album" },
    };
}

const continued = (position: number) => ({
    queue: [song("x"), song("y"), song("x")],
    currentIndex: 0,
    position,
    isShuffle: false,
    shuffleOrder: [],
});

async function loadPlayerModules() {
    const [state, playback, controls, orchestrator, runtime] =
        await Promise.all([
            import("../lib/audio-state-context"),
            import("../lib/audio-playback-context"),
            import("../lib/audio-controls-context"),
            import("../components/player/AudioPlaybackOrchestrator"),
            import("../lib/audio-engine/audioPlaybackOrchestratorRuntime"),
        ]);
    return { ...state, ...playback, ...controls, ...orchestrator, ...runtime };
}

export async function mountPlayer() {
    const { createRoot } = await import("react-dom/client");
    const modules = await loadPlayerModules();
    const controls: { current?: ReturnType<typeof modules.useAudioControls> } =
        {};
    function Probe() {
        controls.current = modules.useAudioControls();
        return createElement(modules.AudioPlaybackOrchestrator);
    }
    const root = createRoot(document.createElement("div"));
    const client = new QueryClient();
    const probe = createElement(
        modules.AudioControlsProvider,
        null,
        createElement(Probe),
    );
    await act(async () =>
        root.render(
            createElement(
                QueryClientProvider,
                { client },
                createElement(
                    modules.AudioStateProvider,
                    { userId: "listener" },
                    createElement(modules.AudioPlaybackProvider, null, probe),
                ),
            ),
        ),
    );
    return {
        engine: modules.audioEngine,
        controls: () => {
            assert.ok(controls.current);
            return controls.current;
        },
        close: async () => {
            await act(async () => root.unmount());
            client.clear();
        },
    };
}

export type Player = Awaited<ReturnType<typeof mountPlayer>>;
type Controls = ReturnType<Player["controls"]>;
type Step = (controls: Controls) => void;

/** Let engine callbacks, promises and React effects finish. */
export const settle = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
    });

export async function run(player: Player, step: Step) {
    await act(async () => step(player.controls()));
    await settle();
}

function currentMedia() {
    const media = ControlledMedia.all.findLast(
        (item) => item.src === streamUrl("x"),
    );
    assert.equal(media !== undefined, true, "the track has a media element");
    return media as ControlledMedia;
}

const restore =
    (position: number): Step =>
    (controls) =>
        void controls.restoreQueue(continued(position));
const seek =
    (position: number): Step =>
    (controls) =>
        controls.seek(position);
const selectRow =
    (index: number): Step =>
    (controls) =>
        controls.playQueueIndex(index);
const play: Step = (controls) => controls.playTracks([song("x")]);

/** Steps before the media is ready, and the position it must start from. */
const loadingCases: [string, Step[], number][] = [
    ["a continued track", [restore(87)], 87],
    ["the loading track when it is continued", [play, restore(87)], 87],
    [
        "an earlier seek when the track is continued",
        [play, seek(30), restore(87)],
        87,
    ],
    [
        "another occurrence after continuing",
        [play, restore(87), selectRow(2)],
        0,
    ],
    ["the same row after continuing", [play, restore(87), selectRow(0)], 0],
    ["a seek after continuing", [restore(87), seek(120)], 120],
    ["a seek to the start after continuing", [play, restore(87), seek(0)], 0],
    [
        "another occurrence after a seek",
        [restore(87), seek(120), selectRow(2)],
        0,
    ],
];

/** Prove start positions with the real engine and its own callback order. */
export function testContinuedStarts(engine: "native" | "howler") {
    installBrowser(engine);
    let player: Player;
    afterEach(async () => {
        await player.close();
        localStorage.clear();
    });
    after(() => GlobalRegistrator.unregister());

    for (const [name, steps, expected] of loadingCases)
        test(`${engine}: ${name} starts at ${expected}`, async () => {
            player = await mountPlayer();
            assert.equal(player.engine.getActiveEngineDescriptor(), engine);
            for (const step of steps) await run(player, step);
            const media = currentMedia();
            await act(async () => media.finishLoading());
            await settle();
            assert.equal(media.currentTime, expected);
            assert.equal(media.paused, false);
        });

    test(`${engine}: a loaded track moves to the continued position`, async () => {
        player = await mountPlayer();
        await run(player, play);
        const media = currentMedia();
        await act(async () => media.finishLoading());
        await settle();
        await run(player, (controls) => controls.pause());
        assert.equal(media.paused, true);
        await run(player, restore(87));
        assert.equal(currentMedia() === media, true);
        assert.equal(media.currentTime, 87);
        assert.equal(media.paused, false);
    });
}
