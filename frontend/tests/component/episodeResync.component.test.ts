import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
import type { Podcast } from "../../lib/audio-state-context";
import type { ProgressSave } from "../../lib/audio/progressWriter";

GlobalRegistrator.register({ url: "http://localhost/podcasts" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

type Saved = { currentTime: number; isFinished: boolean };
/** Progress on the server. The listener's phone can change it. */
let server: Saved | null = null;
let answer: () => Promise<unknown> = async () => undefined;
const getPodcast = mock.fn(async (_id: string) => {
    const progress = server;
    await answer();
    return { episodes: [{ id: "one", progress }] };
});
mock.module("@/lib/api", { exports: { api: { getPodcast } } });
mock.module("@/lib/audio-engine/audioPlaybackOrchestratorRuntime", {
    exports: {
        audioEngine: { getDuration: () => 1800, getCurrentTime: () => 600 },
    },
});
/** Whether the writer accepts the server state. It refuses during a write. */
let adoptable = true;

beforeEach(() => {
    getPodcast.mock.resetCalls();
    answer = async () => undefined;
    server = null;
    adoptable = true;
});

function episode(id: string, currentTime: number): Podcast {
    return {
        id: `show:${id}`,
        title: id,
        podcastTitle: "Show",
        coverUrl: null,
        duration: 1800,
        progress: {
            currentTime,
            progress: 0,
            isFinished: false,
            lastPlayedAt: new Date(),
        },
    };
}

function save(currentTime: number, id = "show:one"): ProgressSave {
    return {
        kind: "podcast",
        id,
        currentTime,
        duration: 1800,
        isFinished: false,
    };
}

async function show(state: "hidden" | "visible") {
    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
    });
    await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
    });
}

async function setup(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { useEpisodeResync } =
        await import("../../components/player/hooks/useEpisodeResync");
    const root = createRoot(document.createElement("div"));
    const seeks: number[] = [];
    const writes: number[] = [];
    let accept = true;
    let submit: (save: ProgressSave) => Promise<boolean>;
    const saveProgress = async ({ currentTime }: ProgressSave) => {
        writes.push(currentTime);
        return accept;
    };
    const seek = (time: number) => {
        seeks.push(time);
        // The player saves on every seek event, before seek returns.
        void submit({ ...save(time), intent: "seek" });
    };
    let props = {
        episode: episode("one", 600) as Podcast | null,
        isPlaying: false,
    };
    function Probe(current: typeof props) {
        submit = useEpisodeResync({
            ...current,
            saveProgress,
            adoptRemote: () => adoptable,
            seek,
        });
        return null;
    }
    const render = (change: Partial<typeof props> = {}) => {
        props = { ...props, ...change };
        return act(async () => root.render(createElement(Probe, props)));
    };
    await render();
    t.after(() => act(async () => root.unmount()));
    return {
        seeks,
        writes,
        render,
        store: (time: number, accepted = true) =>
            act(async () => {
                accept = accepted;
                await submit(save(time));
            }),
    };
}

/** Return to the page, and hold the answer until the listener has acted. */
async function actDuringLookup(action: () => Promise<unknown>) {
    const held = Promise.withResolvers<void>();
    answer = () => held.promise;
    await show("visible");
    assert.equal(getPodcast.mock.callCount(), 1);
    await action();
    await act(async () => held.resolve());
}

test("a paused episode follows the phone without saving the position again", async (t) => {
    const h = await setup(t);
    server = { currentTime: 1200, isFinished: false };
    await show("hidden");
    assert.equal(getPodcast.mock.callCount(), 0);
    await show("visible");
    assert.deepEqual(h.seeks, [1200]);
    assert.deepEqual(h.writes, []);

    await show("visible");
    assert.deepEqual(h.seeks, [1200]);
});

test("compares with the last accepted save and not with a failed one", async (t) => {
    const h = await setup(t);
    server = { currentTime: 700, isFinished: false };
    await h.store(700);
    await h.store(900, false);
    await show("visible");
    assert.deepEqual(h.seeks, []);

    server = { currentTime: 300, isFinished: false };
    await show("visible");
    assert.deepEqual(h.seeks, [300]);
});

test("ignores saves of other media", async (t) => {
    const h = await setup(t);
    server = { currentTime: 600, isFinished: false };
    await act(async () => h.store(50));
    await h.render({ episode: episode("two", 0) });
    await h.render({ episode: episode("one", 600) });
    await show("visible");
    assert.deepEqual(h.seeks, []);
});

for (const [name, change] of [
    ["while playing", { isPlaying: true }],
    ["for other media", { episode: null }],
] as const) {
    test(`does not look up progress ${name}`, async (t) => {
        const h = await setup(t);
        await h.render(change);
        await show("visible");
        assert.equal(getPodcast.mock.callCount(), 0);
    });
}

type Harness = Awaited<ReturnType<typeof setup>>;
const interruptions: [string, (h: Harness) => Promise<unknown>][] = [
    ["playback started", (h) => h.render({ isPlaying: true })],
    [
        "playback started and stopped",
        async (h) => {
            await h.render({ isPlaying: true });
            await h.render({ isPlaying: false });
        },
    ],
    ["the episode changed", (h) => h.render({ episode: episode("two", 0) })],
    ["the listener moved", (h) => h.render({ episode: episode("one", 40) })],
    ["this tab saved", (h) => h.store(640)],
];
for (const [name, interrupt] of interruptions) {
    test(`drops an answer that arrives after ${name}`, async (t) => {
        const h = await setup(t);
        server = { currentTime: 1200, isFinished: false };
        await actDuringLookup(() => interrupt(h));
        assert.deepEqual(h.seeks, []);
    });
}

test("keeps its position while a newer save is being sent", async (t) => {
    const h = await setup(t);
    server = { currentTime: 1200, isFinished: false };
    adoptable = false;
    await show("visible");
    assert.deepEqual(h.seeks, []);
    adoptable = true;
    await show("visible");
    assert.deepEqual(h.seeks, [1200]);
});

test("stays silent when the lookup fails", async (t) => {
    const h = await setup(t);
    answer = () => Promise.reject(new Error("offline"));
    await show("visible");
    assert.equal(getPodcast.mock.callCount(), 1);
    assert.deepEqual(h.seeks, []);
});
