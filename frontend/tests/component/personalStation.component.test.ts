import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, useEffect, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type {
    StationBatch,
    StationBatchRequest,
    StationSettings,
} from "../../lib/api/station";
import type { Track } from "../../lib/audio-state-context";
import type { Episode } from "../../features/podcast/types";

GlobalRegistrator.register({ url: "http://localhost/radio" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const song = (id: string, extra: Partial<Track> = {}): Track => ({
    id,
    title: id,
    artist: { name: `artist ${id}` },
    album: { title: "Album" },
    duration: 180,
    ...extra,
});
const songs = (prefix: string, count: number, extra: Partial<Track> = {}) =>
    Array.from({ length: count }, (_, index) =>
        song(`${prefix}${index}`, extra),
    );
type Reply = StationBatch;
const reply = (tracks: Track[], extra: Partial<Reply> = {}): Reply => ({
    tracks,
    exhausted: tracks.length === 0,
    sources: null,
    ...extra,
});

let session = 0;
let answer: () => Promise<Reply> = async () => reply([]);
const next = mock.fn((_request: StationBatchRequest, _signal: AbortSignal) =>
    answer(),
);
/** Tuning on the server. Another device can change it. */
let stored: StationSettings = {
    familiarity: 50,
    energy: null,
    sources: "LIBRARY",
};
let readSettings = async () => stored;
const saves: StationSettings[] = [];
const vibe = mock.fn(async (_id: string) => ({ tracks: songs("vibe", 2) }));
const api = {
    captureSession: () => {
        const owner = session;
        return () => owner === session;
    },
    getPlaybackState: async () => null,
    savePlaybackState: async () => null,
    clearPlaybackState: async () => {},
    getTrack: async (id: string) => song(id),
    getAudiobook: async () => null,
    getPodcast: async () => null,
    getVibeSimilarTracks: vibe,
    getNextStationTracks: next,
    getStationSettings: () => readSettings(),
    saveStationSettings: async (settings: StationSettings) => {
        saves.push(settings);
        stored = settings;
        return settings;
    },
};
const notices: string[] = [];
// sonner ships separate CJS and ESM builds, so patch the shared object.
for (const kind of ["info", "error"] as const) {
    mock.method(toast, kind, (message: string) => notices.push(message));
}
const group = { isInGroup: false };
mock.module("@/lib/api", { exports: { api } });
mock.module("@/lib/listen-together-context", {
    exports: { useListenTogether: () => group },
});

const pendingGroupKey = "soundspan_listen_together_membership_pending";
const sessionKey = "soundspan_playback:alice:station_session";

async function createStation() {
    const { createRoot } = await import("react-dom/client");
    const { AudioStateProvider, useAudioState } =
        await import("../../lib/audio-state-context");
    const { AudioPlaybackProvider, usePlaybackStatus } =
        await import("../../lib/audio-playback-context");
    const { AudioControlsProvider, useAudioControls } =
        await import("../../lib/audio-controls-context");
    const { StationProvider, useStation } =
        await import("../../lib/station/station-context");
    const { StationGroupGuard } =
        await import("../../lib/station/StationGroupGuard");
    const { StationTuning } =
        await import("../../features/station/components/StationTuning");
    const client = new QueryClient();
    const container = document.createElement("div");
    const root = createRoot(container);
    const useSnapshot = () => ({
        state: useAudioState(),
        controls: useAudioControls(),
        status: usePlaybackStatus(),
        station: useStation(),
    });
    const probe: { current?: ReturnType<typeof useSnapshot> } = {};
    // Automatic Match Vibe asks at the last queue entry, like the player does.
    function Probe() {
        const snapshot = useSnapshot();
        useEffect(() => {
            probe.current = snapshot;
        });
        const { currentTrack, currentIndex, queue } = snapshot.state;
        const { startVibeMode } = snapshot.controls;
        const isLast =
            Boolean(currentTrack) && currentIndex === queue.length - 1;
        useEffect(() => {
            if (isLast) void startVibeMode({ automatic: true });
        }, [isLast, startVibeMode]);
        return null;
    }
    const nest = (...providers: ((children: ReactNode) => ReactNode)[]) =>
        providers.reduceRight<ReactNode>(
            (children, wrap) => wrap(children),
            [
                createElement(StationGroupGuard, { key: "guard" }),
                createElement(Probe, { key: "probe" }),
            ],
        );
    const render = (extra?: ReactNode) =>
        act(async () =>
            root.render(
                nest(
                    (children) =>
                        createElement(
                            QueryClientProvider,
                            { client },
                            children,
                        ),
                    (children) =>
                        createElement(
                            AudioStateProvider,
                            { userId: "alice" },
                            children,
                        ),
                    (children) =>
                        createElement(AudioPlaybackProvider, null, children),
                    (children) =>
                        createElement(AudioControlsProvider, null, children),
                    (children) =>
                        createElement(
                            StationProvider,
                            { userId: "alice" },
                            children,
                            extra,
                        ),
                ),
            ),
        );
    const read = () => {
        assert.ok(probe.current);
        return probe.current;
    };
    await render();
    return {
        read,
        render,
        container,
        showTuning: () =>
            render(createElement(StationTuning, { userId: "alice" })),
        unmount: async () => {
            await act(async () => root.unmount());
            client.clear();
        },
    };
}

let view: Awaited<ReturnType<typeof createStation>>;
const queueIds = () => view.read().state.queue.map((item) => item.id);
const status = () => view.read().station.status;
const settle = () => act(async () => void (await wait(5)));
/** Run one player or station action and let its effects finish. */
async function run(action: (now: ReturnType<typeof view.read>) => unknown) {
    await act(async () => void action(view.read()));
    await settle();
}
async function skip(times: number) {
    for (let count = 0; count < times; count += 1) {
        await run(({ controls }) => controls.next());
    }
}
/** Answer one request with songs and later ones with nothing. */
function answerOnce(tracks: Track[]) {
    answer = async () => {
        answer = async () => reply([]);
        return reply(tracks);
    };
}
/** Start a station that plays `count` songs named a0, a1 and so on. */
async function startStation(count = 10) {
    answerOnce(songs("a", count));
    await run(({ station }) => station.start());
}
/** Hold the next answers back until the test releases them. */
function holdAnswers() {
    const releases: ((value: Reply) => void)[] = [];
    answer = () => new Promise((resolve) => releases.push(resolve));
    return (value: Reply) => act(async () => void releases.shift()?.(value));
}

beforeEach(async () => {
    localStorage.clear();
    session += 1;
    group.isInGroup = false;
    notices.length = 0;
    saves.length = 0;
    stored = { familiarity: 50, energy: null, sources: "LIBRARY" };
    vibe.mock.resetCalls();
    next.mock.resetCalls();
    answer = async () => reply([]);
    view = await createStation();
});
afterEach(() => view.unmount());

test("one press plays the station, and it refills at five upcoming songs", async () => {
    await startStation();
    assert.equal(status(), "playing");
    assert.equal(view.read().state.currentTrack?.id, "a0");
    assert.equal(view.read().status.isPlaying, true);
    answer = async () => reply(songs("b", 10));
    await skip(3);
    assert.equal(next.mock.callCount(), 1);
    await skip(1);
    assert.equal(next.mock.callCount(), 2);
    assert.equal(queueIds().length, 20);
    assert.equal(view.read().state.currentTrack?.id, "a4");
    const request = next.mock.calls[1].arguments[0];
    assert.equal(request.recentTracks.length, 10);
    assert.equal(request.recentTracks.at(-1)?.id, "a9");
});

test("a paused song stays paused after a refill", async () => {
    await startStation();
    const release = holdAnswers();
    await skip(4);
    await run(({ controls }) => controls.pause());
    await release(reply(songs("b", 10)));
    assert.equal(queueIds().length, 20);
    assert.equal(view.read().status.isPlaying, false);
    assert.equal(view.read().state.currentTrack?.id, "a4");
});

test("only one request runs, and a song added meanwhile keeps its place", async () => {
    await startStation();
    const release = holdAnswers();
    await skip(5);
    await run(({ controls }) => controls.addToQueue(song("mine")));
    assert.equal(next.mock.callCount(), 2);
    await release(reply(songs("b", 10)));
    assert.deepEqual(queueIds().slice(9, 12), ["a9", "mine", "b0"]);
    assert.equal(status(), "playing");
});

test("shuffle covers the songs that a refill adds", async () => {
    await run(({ controls }) => controls.toggleShuffle());
    await startStation();
    answer = async () => reply(songs("b", 10));
    await skip(4);
    const { shuffleIndices, queue } = view.read().state;
    assert.equal(queue.length, 20);
    assert.equal(new Set(shuffleIndices).size, 20);
    await skip(1);
    assert.equal(view.read().state.isShuffle, true);
});

test("a reply after the queue was replaced changes nothing", async () => {
    await startStation();
    const release = holdAnswers();
    await skip(4);
    await run(({ controls }) => controls.playTracks(songs("album", 3)));
    assert.equal(status(), "off");
    assert.equal(next.mock.calls[1].arguments[1].aborted, true);
    await release(reply(songs("b", 10)));
    assert.deepEqual(queueIds(), ["album0", "album1", "album2"]);
});

test("music chosen while the station starts wins", async () => {
    const release = holdAnswers();
    await run(({ station }) => void station.start());
    assert.equal(status(), "starting");
    await run(({ controls }) => controls.playTrack(song("chosen")));
    await release(reply(songs("a", 10)));
    assert.equal(view.read().state.currentTrack?.id, "chosen");
    assert.equal(
        queueIds().some((id) => id.startsWith("a")),
        false,
    );
    assert.equal(status(), "off");
});

const remote = songs("tidal:", 10, { streamSource: "tidal", tidalTrackId: 1 });

test("a tuning change during the first load restarts the selection", async () => {
    const release = holdAnswers();
    await run(({ station }) => void station.start());
    await run(({ station }) => station.retune("LIBRARY"));
    await release(reply(remote));
    assert.equal(view.read().state.currentTrack, null);
    assert.equal(status(), "starting");
    assert.equal(next.mock.callCount(), 2);
    await release(reply(songs("a", 10)));
    assert.equal(view.read().state.currentTrack?.id, "a0");
    assert.equal(status(), "playing");
});

test("a start waits for an unsaved tuning change", async () => {
    answerOnce(songs("a", 10));
    let done = () => {};
    await run(({ station }) => void (done = station.holdTuning()));
    await run(({ station }) => void station.start());
    assert.equal(next.mock.callCount(), 0);
    await run(({ station }) => station.retune("LIBRARY"));
    await run(() => done());
    assert.equal(next.mock.callCount(), 1);
    assert.equal(status(), "playing");
});

test("music chosen while a start waits for tuning wins", async () => {
    let done = () => {};
    await run(({ station }) => void (done = station.holdTuning()));
    await run(({ station }) => void station.start());
    await run(({ controls }) => controls.playTracks(songs("album", 3)));
    await run(() => done());
    assert.equal(next.mock.callCount(), 0);
    assert.equal(view.read().state.currentTrack?.id, "album0");
    assert.equal(status(), "off");
});

const audiobook = {
    id: "book",
    title: "Book",
    author: "Author",
    coverUrl: null,
    duration: 60,
};
const podcast = {
    id: "show:1",
    title: "Episode",
    podcastTitle: "Show",
    coverUrl: null,
    duration: 60,
};
type Controls = ReturnType<typeof view.read>["controls"];
const restore = {
    queue: songs("other", 2),
    currentIndex: 1,
    position: 30,
    isShuffle: false,
    shuffleOrder: [],
};
const endings: [string, (controls: Controls) => unknown][] = [
    ["playing one of its own songs alone", (c) => c.playTrack(song("a3"))],
    ["clearing the queue", (c) => c.clearQueue()],
    ["an audiobook", (c) => c.playAudiobook(audiobook)],
    ["a podcast", (c) => c.playPodcast(podcast)],
    ["a queue from another device", (c) => c.restoreQueue(restore)],
    ["Match Vibe", (c) => c.startVibeMode()],
    ["song radio", (c) => c.setUpcoming(songs("radio", 3))],
];
for (const [name, action] of endings) {
    test(`${name} ends the station`, async () => {
        await startStation();
        await run(({ controls }) => action(controls));
        assert.equal(status(), "off");
        assert.equal(localStorage.getItem(sessionKey), null);
        await skip(3);
        assert.equal(next.mock.callCount(), 1);
    });
}

test("refills and tuning changes do not start another play", async () => {
    await startStation();
    const release = holdAnswers();
    await skip(4);
    const { playOccurrence } = view.read().state;
    await release(reply(songs("b", 10)));
    await run(({ station }) => station.retune("ALL"));
    await release(reply(songs("c", 10)));
    assert.equal(queueIds().at(-1), "c9");
    assert.equal(view.read().state.playOccurrence, playOccurrence);
});

/** End the last song while the refill is still loading. */
async function endWhileLoading() {
    const release = holdAnswers();
    await run(({ station }) => void station.start());
    await release(reply(songs("a", 2)));
    await settle();
    await skip(1);
    await run(({ controls }) => controls.advanceQueue(null));
    assert.equal(view.read().state.currentTrack?.id, "a1");
    return release;
}

test("songs that arrive after the last one ended play on", async () => {
    const release = await endWhileLoading();
    await release(reply(songs("b", 10)));
    await settle();
    assert.equal(view.read().state.currentTrack?.id, "b0");
    assert.equal(view.read().status.isPlaying, true);
});

for (const first of ["the songs", "the end"] as const) {
    test(`playback goes on with ${first} first in one update`, async () => {
        const release = holdAnswers();
        await run(({ station }) => void station.start());
        await release(reply(songs("a", 2)));
        await settle();
        await skip(1);
        let supply: (batch: Reply) => void = () => {};
        await run(({ station }) => {
            answer = () => new Promise((resolve) => (supply = resolve));
            void station.retune("ALL");
        });
        await settle();
        const { controls } = view.read();
        const land = async () => {
            supply(reply(songs("b", 10)));
            for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
        };
        await act(async () => {
            if (first === "the end") controls.advanceQueue(null);
            await land();
            if (first === "the songs") controls.advanceQueue(null);
        });
        await settle();
        assert.equal(view.read().state.currentTrack?.id, "b0");
        assert.equal(view.read().status.isPlaying, true);
    });
}

const decisions: [string, (now: ReturnType<typeof view.read>) => unknown][] = [
    ["a pause", ({ controls }) => controls.pause()],
    ["playing the last song again", ({ controls }) => controls.play()],
    ["turning the station off", ({ station }) => station.stop()],
    ["other music", ({ controls }) => controls.playTrack(song("other"))],
];
for (const [name, decide] of decisions) {
    test(`${name} after the last song keeps late songs from starting`, async () => {
        const release = await endWhileLoading();
        await run(decide);
        const { currentTrack } = view.read().state;
        const { isPlaying } = view.read().status;
        await release(reply(songs("b", 10)));
        await settle();
        assert.equal(view.read().state.currentTrack?.id, currentTrack?.id);
        assert.equal(view.read().status.isPlaying, isPlaying);
    });
}

const openings: [string, (now: ReturnType<typeof view.read>) => unknown][] = [
    ["shuffle", ({ controls }) => controls.toggleShuffle()],
    ["repeat", ({ controls }) => controls.toggleRepeat()],
];
for (const [name, open] of openings) {
    test(`turning on ${name} after exhaustion starts no old song`, async () => {
        await startStation(3);
        await skip(2);
        await run(({ controls }) => controls.advanceQueue(null));
        assert.equal(status(), "exhausted");
        const { playOccurrence } = view.read().state;
        await run(open);
        await settle();
        assert.equal(view.read().state.currentTrack?.id, "a2");
        assert.equal(view.read().state.playOccurrence, playOccurrence);
    });
}

test("a song that is still playing is not cut off by late songs", async () => {
    const release = holdAnswers();
    await run(({ station }) => void station.start());
    await release(reply(songs("a", 2)));
    await settle();
    await skip(1);
    // Next has nowhere to go yet. That is not an end.
    await skip(1);
    await release(reply(songs("b", 10)));
    await settle();
    assert.equal(view.read().state.currentTrack?.id, "a1");
});

test("a queued episode ends the station when it starts to play", async () => {
    await startStation();
    const show = { id: "show", title: "Show", coverUrl: null };
    const episode = { id: "1", title: "Episode", duration: 60 } as Episode;
    await run(({ controls }) => controls.playEpisodeNext(episode, show));
    assert.equal(status(), "playing");
    await skip(1);
    assert.equal(view.read().state.playbackType, "podcast");
    assert.equal(status(), "off");
    assert.equal(localStorage.getItem(sessionKey), null);
});

test("a restored audiobook ends the station", async () => {
    await startStation();
    await run(({ state }) => {
        state.setCurrentAudiobook(audiobook);
        state.setPlaybackType("audiobook");
    });
    assert.equal(status(), "off");
});

test("Next, Play next and Play now keep the station running", async () => {
    await startStation();
    await run(({ controls }) => controls.playNext(song("soon")));
    await run(({ controls }) => controls.playNow(song("now")));
    await skip(1);
    assert.equal(status(), "playing");
});

test("a tuning change replaces only station songs that did not play", async () => {
    await startStation();
    await skip(1);
    // Even a station song belongs to the listener once they queue it.
    await run(({ controls, state }) =>
        controls.addToQueue(state.queue[0] as Track),
    );
    await run(({ controls }) => controls.playNext(song("mine")));
    answer = async () => reply(songs("b", 10));
    await run(({ station }) => station.retune("ALL"));
    assert.deepEqual(queueIds().slice(0, 5), ["a0", "a1", "mine", "a0", "b0"]);
    assert.equal(queueIds().length, 14);
    assert.equal(view.read().state.currentTrack?.id, "a1");
    // Songs that leave the queue are not reported as heard.
    const reported = next.mock.calls[1].arguments[0].recentTracks;
    assert.deepEqual(
        reported.map((ref) => ref.id),
        ["a0", "a1", "mine", "a0"],
    );
});

test("a reply for the previous tuning is dropped", async () => {
    await startStation();
    const release = holdAnswers();
    await skip(4);
    await run(({ station }) => station.retune("ALL"));
    assert.equal(next.mock.callCount(), 3);
    await release(reply(songs("old", 10)));
    await release(reply(songs("new", 10)));
    assert.equal(
        queueIds().some((id) => id.startsWith("old")),
        false,
    );
    assert.equal(queueIds().at(-1), "new9");
});

test("choosing only the library drops upcoming remote songs at once", async () => {
    answerOnce([
        ...songs("a", 2),
        ...songs("tidal:", 3, { streamSource: "tidal", tidalTrackId: 1 }),
    ]);
    await run(({ station }) => station.start());
    const release = holdAnswers();
    await run(({ station: live }) => live.retune("LIBRARY"));
    assert.deepEqual(queueIds(), ["a0", "a1"]);
    await release(reply(songs("b", 10)));
    assert.deepEqual(queueIds().slice(0, 2), ["a0", "b0"]);
});

test("a source change that empties the queue refills it", async () => {
    answerOnce(remote);
    await run(({ station }) => station.start());
    await run(({ controls }) => controls.playNow(song("mine")));
    const release = holdAnswers();
    await run(({ station }) => station.retune("LIBRARY"));
    // The played remote song leaves too, so a new shuffle cannot repeat it.
    assert.deepEqual(queueIds(), ["mine"]);
    assert.equal(status(), "playing");
    await release(reply(songs("b", 10)));
    assert.deepEqual(queueIds().slice(0, 2), ["mine", "b0"]);
    assert.equal(status(), "playing");
});

test("a long session keeps 50 played songs and still reports the others", async () => {
    let batch = 0;
    answer = async () => reply(songs(`batch${(batch += 1)}-`, 10));
    await run(({ station }) => station.start());
    const start = view.read().state.playOccurrence;
    await skip(70);
    const { state } = view.read();
    assert.equal(state.currentIndex, 50);
    assert.equal(state.currentTrack?.id, state.queue[50].id);
    assert.equal(state.currentTrack?.id, "batch8-0");
    assert.equal(state.playOccurrence, start + 70);
    const { recentTracks } = next.mock.calls.at(-1)!.arguments[0];
    assert.equal(recentTracks[0].id, "batch1-0");
    assert.equal(
        new Set(recentTracks.map((ref) => ref.id)).size,
        recentTracks.length,
    );
});

test("refills resume after a failure deep in a long session", async () => {
    // One id throughout: only the play occurrence tells two entries apart.
    const load = async () =>
        reply(Array.from({ length: 10 }, () => song("same")));
    answer = load;
    await run(({ station }) => station.start());
    await skip(60);
    answer = () =>
        Promise.reject(Object.assign(new Error("refused"), { status: 400 }));
    for (let song = 0; song < 10 && status() === "playing"; song += 1) {
        await skip(1);
    }
    assert.equal(status(), "failed");
    assert.equal(view.read().state.currentIndex, 50);
    answer = load;
    const requests = next.mock.callCount();
    await settle();
    assert.equal(next.mock.callCount(), requests);
    await skip(1);
    assert.equal(status(), "playing");
    assert.equal(next.mock.callCount(), requests + 1);
});

/** A station that switched to the library and has five songs left. */
async function startLibraryStation() {
    await startStation();
    answerOnce(songs("b", 5));
    await run(({ station }) => station.retune("LIBRARY"));
    assert.deepEqual(queueIds(), ["a0", "b0", "b1", "b2", "b3", "b4"]);
}

test("the station follows a source change from another device", async () => {
    await startLibraryStation();
    next.mock.resetCalls();
    answer = async () => reply(remote, { sources: "ALL" });
    await skip(1);
    assert.equal(next.mock.callCount(), 1);
    assert.equal(queueIds().includes("tidal:9"), true);
    assert.equal(status(), "playing");
    await settle();
    assert.equal(next.mock.callCount(), 1);
});

test("the controls show the source in use, and the next save keeps it", async () => {
    await view.showTuning();
    await settle();
    const pressed = (label: string) =>
        Array.from(view.container.querySelectorAll("button"))
            .find((node) => node.textContent === label)
            ?.getAttribute("aria-pressed") === "true";
    const slide = (value: number) =>
        act(async () => {
            const input = view.container.querySelector("input");
            assert.ok(input);
            Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )?.set?.call(input, String(value));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });
    await startLibraryStation();
    assert.equal(pressed("My library"), true);
    // Another device saves All sources while a slider edit is pending here.
    stored = { ...stored, sources: "ALL" };
    answer = async () => reply(remote, { sources: "ALL" });
    await slide(80);
    await skip(1);
    assert.equal(pressed("All sources"), true);
    assert.equal(view.container.querySelector("input")?.value, "80");
    await act(async () => void (await wait(600)));
    assert.deepEqual(saves, [
        { familiarity: 20, energy: null, sources: "ALL" },
    ]);
});

test("a slow first settings read cannot bring back the old source", async () => {
    const old = { ...stored };
    let finish: (settings: StationSettings) => void = () => {};
    readSettings = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    await view.showTuning();
    readSettings = async () => stored;
    // Another device saves All sources before the first read returns.
    stored = { ...stored, sources: "ALL" };
    answer = async () => reply(remote, { sources: "ALL" });
    await run(({ station }) => station.start());
    await act(async () => finish(old));
    await settle();
    const all = Array.from(view.container.querySelectorAll("button")).find(
        (node) => node.textContent === "All sources",
    );
    assert.equal(all?.getAttribute("aria-pressed"), "true");
});

for (const [name, tracks] of [
    ["songs that must leave again", remote],
    ["no readable song", []],
] as const) {
    test(`a batch with ${name} waits for the next song`, async () => {
        await startLibraryStation();
        next.mock.resetCalls();
        answer = async () =>
            reply([...tracks], { sources: "LIBRARY", exhausted: false });
        await skip(1);
        await settle();
        assert.equal(next.mock.callCount(), 1);
        assert.equal(status(), "failed");
        await skip(1);
        assert.equal(next.mock.callCount(), 2);
    });
}

test("the playing remote song leaves once playback moves on", async () => {
    answerOnce(remote);
    await run(({ station }) => station.start());
    const release = holdAnswers();
    await run(({ station }) => station.retune("LIBRARY"));
    await release(reply(songs("b", 10)));
    assert.deepEqual(queueIds().slice(0, 2), ["tidal:0", "b0"]);
    await skip(1);
    assert.equal(view.read().state.currentTrack?.id, "b0");
    assert.equal(view.read().state.currentIndex, 0);
    assert.equal(queueIds().includes("tidal:0"), false);
    assert.equal(status(), "playing");
});

test("an exhausted station says so once, tries again later and blocks Match Vibe", async () => {
    await startStation(3);
    assert.equal(status(), "exhausted");
    assert.equal(notices.length, 1);
    const requests = next.mock.callCount();
    await skip(2);
    assert.equal(view.read().state.currentTrack?.id, "a2");
    assert.equal(next.mock.callCount(), requests + 2);
    assert.equal(notices.length, 1);
    assert.equal(vibe.mock.callCount(), 0);
    assert.deepEqual(queueIds(), ["a0", "a1", "a2"]);
});

test("Match Vibe returns after the station is turned off", async () => {
    await startStation(3);
    await skip(2);
    await run(({ station }) => station.stop());
    assert.deepEqual(queueIds().slice(0, 1), ["a2"]);
    assert.equal(vibe.mock.callCount(), 1);
});

test("a failed refill waits for the next song", async () => {
    await startStation();
    answer = () =>
        Promise.reject(Object.assign(new Error("refused"), { status: 400 }));
    await skip(4);
    assert.equal(status(), "failed");
    assert.equal(next.mock.callCount(), 2);
    answer = async () => reply(songs("b", 10));
    await run(({ controls }) => controls.addToQueue(song("mine")));
    assert.equal(next.mock.callCount(), 2);
    await skip(1);
    assert.equal(status(), "playing");
    assert.equal(queueIds().length, 21);
});

test("the station asks nothing of an unreachable server and refills later", async (t) => {
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    t.after(() => setOfflineLibrary(false));
    await startStation();
    await act(async () => setOfflineLibrary(true));
    await skip(5);
    await run(({ station }) => station.start());
    assert.equal(next.mock.callCount(), 1);
    assert.equal(status(), "playing");
    assert.deepEqual(notices, [
        "Your station needs a connection to the server",
    ]);
    answer = async () => reply(songs("b", 10));
    await act(async () => setOfflineLibrary(false));
    await settle();
    assert.equal(next.mock.callCount(), 2);
    assert.equal(queueIds().length, 20);
});

test("a refill that a lost connection ended continues after a reconnect", async (t) => {
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    t.after(() => setOfflineLibrary(false));
    await startStation();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    /** `settle` would wait for a timer that never fires here. */
    const step = (work: () => void) =>
        act(async () => {
            work();
            await new Promise((resolve) => setImmediate(resolve));
        });
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    for (let count = 0; count < 4; count += 1) {
        await step(() => view.read().controls.next());
    }
    await step(() => setOfflineLibrary(true));
    await step(() => t.mock.timers.tick(1_000));
    await step(() => t.mock.timers.tick(4_000));
    assert.equal(status(), "failed");
    assert.equal(next.mock.callCount(), 4);

    answer = async () => reply(songs("b", 10));
    await step(() => setOfflineLibrary(false));
    assert.equal(next.mock.callCount(), 5);
    assert.equal(status(), "playing");
    assert.equal(queueIds().length, 20);
});

test("a reconnect does not repeat a request that the server refused", async (t) => {
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    t.after(() => setOfflineLibrary(false));
    await startStation();
    answer = () =>
        Promise.reject(Object.assign(new Error("refused"), { status: 400 }));
    await skip(4);
    await act(async () => setOfflineLibrary(true));
    await act(async () => setOfflineLibrary(false));
    await settle();
    assert.equal(next.mock.callCount(), 2);
    assert.equal(status(), "failed");
});

test("the station refuses to start in a group", async () => {
    localStorage.setItem(pendingGroupKey, "1");
    await run(({ station }) => station.start());
    assert.equal(next.mock.callCount(), 0);
    assert.equal(status(), "off");
    assert.equal(notices.length, 1);
});

test("joining a group ends the station", async () => {
    await startStation();
    group.isInGroup = true;
    await view.render();
    // The guard reads the group on its next render.
    await run(({ controls }) => controls.pause());
    assert.equal(status(), "off");
    assert.equal(queueIds().length, 10);
});

async function reload(change?: () => void) {
    await view.unmount();
    change?.();
    view = await createStation();
}

test("a reload continues the station", async () => {
    await startStation();
    await reload();
    assert.equal(status(), "playing");
    answer = async () => reply(songs("b", 10));
    await skip(4);
    assert.equal(queueIds().length, 20);
});

test("a restored queue without station songs ends the station", async () => {
    await startStation();
    await run(({ state }) => state.setQueue(songs("a", 10)));
    assert.equal(status(), "off");
    assert.equal(localStorage.getItem(sessionKey), null);
});

test("signing out ends the station", async () => {
    await startStation();
    assert.notEqual(localStorage.getItem(sessionKey), null);
    await reload(() => undefined);
    assert.equal(status(), "playing");
    session += 1;
    await view.unmount();
    assert.equal(localStorage.getItem(sessionKey), null);
    view = await createStation();
    assert.equal(status(), "off");
});
