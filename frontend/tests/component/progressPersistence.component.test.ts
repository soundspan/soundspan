import assert from "node:assert/strict";
import { after, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";
import type { Audiobook, Podcast } from "../../lib/audio-state-context";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const clock = { time: 20, duration: 100 };
mock.module("@/lib/audio-engine/audioPlaybackOrchestratorRuntime", {
    exports: {
        audioEngine: {
            getCurrentTime: () => clock.time,
            getDuration: () => clock.duration,
        },
    },
});

function book(id: string): Audiobook {
    return { id, title: id, author: "Author", duration: 100, coverUrl: null };
}

function episode(id: string): Podcast {
    return {
        id: "show:" + id,
        title: id,
        podcastTitle: "Show",
        duration: 100,
        coverUrl: null,
    };
}

function response(status = 200, retryAfter = "0") {
    return new Response(JSON.stringify({ success: status === 200 }), {
        status,
        headers: { "Retry-After": retryAfter },
    });
}

function recordRequests(t: TestContext) {
    const calls: unknown[][] = [];
    const signals: AbortSignal[] = [];
    const replies: Array<() => Promise<Response>> = [];
    t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        if (options.method === "DELETE") {
            calls.push([url.split("/api/")[1], "DELETE"]);
            return replies.shift()?.() ?? Promise.resolve(response());
        }
        const body = JSON.parse(String(options.body));
        calls.push([
            url.split("/api/")[1],
            body.currentTime,
            body.duration,
            body.isFinished,
        ]);
        signals.push(options.signal!);
        return replies.shift()?.() ?? Promise.resolve(response());
    });
    return { calls, replies, signals };
}

async function createPlayer() {
    const { useProgressSaveCallbacks } =
        await import("../../components/player/hooks/useProgressPersistence");
    const { useProgressWriter } = await import("../../hooks/useProgressWriter");
    const state = {
        currentAudiobook: book("one") as Audiobook | null,
        currentPodcast: null as Podcast | null,
    };
    const setCurrentAudiobook: React.Dispatch<
        React.SetStateAction<Audiobook | null>
    > = (value) => {
        state.currentAudiobook =
            typeof value === "function" ? value(state.currentAudiobook) : value;
    };
    let callbacks: ReturnType<typeof useProgressSaveCallbacks>;
    let saveProgress: ReturnType<typeof useProgressWriter>[0];
    let episodeSaves: ReturnType<typeof useProgressWriter>[1];
    function Probe() {
        [saveProgress, episodeSaves] = useProgressWriter(
            {
                ...state,
                setCurrentAudiobook,
                playbackType: state.currentAudiobook ? "audiobook" : "podcast",
                setPlaybackType: () => undefined,
            },
            { setCurrentTime: () => undefined },
        );
        callbacks = useProgressSaveCallbacks({
            ...state,
            isBuffering: false,
            saveProgress,
        });
        return null;
    }
    /** Automatic episode saves need listening that is not saved yet. */
    const noteListened = (position = clock.time) => {
        if (state.currentPodcast)
            episodeSaves.noteListened({
                id: state.currentPodcast.id,
                position,
            });
    };
    return {
        Probe,
        state,
        noteListened,
        submit: (input: Parameters<typeof saveProgress>[0]) =>
            saveProgress(input),
        saveBook: (end = false) =>
            act(async () => {
                void callbacks.saveAudiobookProgress(end);
            }),
        saveEpisode: (end = false) =>
            act(async () => {
                noteListened();
                void callbacks.savePodcastProgress(end);
            }),
    };
}

async function setup(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { api } = await import("../../lib/api");
    const { Probe, ...player } = await createPlayer();
    const events: string[] = [];
    const listener = (event: Event) => events.push(event.type);
    const types = ["audiobook-progress-updated", "podcast-progress-updated"];
    types.forEach((key) => window.addEventListener(key, listener));
    api.setToken("test-session");
    clock.time = 20;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const requests = recordRequests(t);
    const root = createRoot(document.createElement("div"));
    const render = (key = "one") =>
        act(() => root.render(React.createElement(Probe, { key })));
    render();
    t.after(() => {
        act(() => root.unmount());
        types.forEach((key) => window.removeEventListener(key, listener));
        api.clearToken();
    });
    return {
        ...requests,
        ...player,
        events,
        render,
        api,
        tick: (ms: number) =>
            act(async () => {
                t.mock.timers.tick(ms);
            }),
    };
}

test("deduplicates only successful positions per item and ignores late book responses", async (t) => {
    const h = await setup(t);
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    await h.saveBook();
    await h.saveBook();
    h.state.currentAudiobook = book("two");
    h.render();
    await h.saveBook();
    await h.saveBook();
    await act(async () => slow.resolve(response()));
    assert.deepEqual(h.calls, [
        ["audiobooks/one/progress", 20, 100, false],
        ["audiobooks/two/progress", 20, 100, false],
    ]);
    assert.equal(h.state.currentAudiobook?.id, "two");
    assert.equal(h.state.currentAudiobook?.progress?.currentTime, 20);
    assert.equal(h.events.length, 2);
});

test("retries a failed pause at the same position and respects Retry-After", async (t) => {
    const h = await setup(t);
    h.replies.push(async () => response(429, "5"));
    await h.saveBook();
    await h.saveBook();
    await h.tick(4999);
    assert.equal(h.calls.length, 1);
    assert.equal(h.events.length, 0);
    await h.tick(1);
    await h.saveBook();
    assert.equal(h.events.length, 1);
    assert.deepEqual(
        h.calls,
        Array(2).fill(["audiobooks/one/progress", 20, 100, false]),
    );
});

test("an episode finish survives pause and Next with the original flag and duration", async (t) => {
    const h = await setup(t);
    h.state.currentAudiobook = null;
    h.state.currentPodcast = episode("one");
    h.render();
    h.replies.push(async () => {
        throw new TypeError("offline");
    });
    clock.time = 99.5;
    await h.saveEpisode(true);
    await h.saveEpisode();
    h.state.currentAudiobook = null;
    h.state.currentPodcast = episode("two");
    h.render();
    clock.time = 20;
    await h.saveEpisode();
    await h.tick(3000);
    const finish = ["podcasts/show/episodes/one/progress", 100, 100, true];
    assert.deepEqual(h.calls, [
        finish,
        ["podcasts/show/episodes/two/progress", 20, 100, false],
        finish,
    ]);
    assert.equal(h.events.length, 2);
});

test("serializes updates and keeps only the latest seek behind a pending save", async (t) => {
    const h = await setup(t);
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    await h.saveBook();
    clock.time = 40;
    await h.saveBook();
    clock.time = 5;
    await h.saveBook();
    assert.equal(h.calls.length, 1);
    await act(async () => slow.resolve(response()));
    assert.deepEqual(h.calls, [
        ["audiobooks/one/progress", 20, 100, false],
        ["audiobooks/one/progress", 5, 100, false],
    ]);
    assert.equal(h.state.currentAudiobook?.progress?.currentTime, 5);
    assert.equal(h.events.length, 1);
});

test("permanent errors do not retry automatically or mark the position saved", async (t) => {
    const h = await setup(t);
    h.replies.push(
        async () => response(403),
        async () => response(404),
    );
    await h.saveBook();
    await h.tick(60000);
    assert.equal(h.calls.length, 1);
    await h.saveBook();
    await h.tick(60000);
    assert.equal(h.calls.length, 2);
    assert.equal(h.events.length, 0);
    await h.saveBook();
    assert.equal(h.events.length, 1);
});

test("transient failures stop after two retries and accept a later save", async (t) => {
    const h = await setup(t);
    h.replies.push(...Array(3).fill(async () => response(503)));
    await h.saveBook();
    for (let i = 0; i < 4; i++) await h.tick(10000);
    assert.equal(h.calls.length, 3);
    assert.equal(h.events.length, 0);
    await h.saveBook();
    assert.equal(h.events.length, 1);
});

test("logout invalidates pending retries before React unmounts the player", async (t) => {
    const h = await setup(t);
    h.replies.push(async () => response(503));
    await h.saveBook();
    h.api.clearToken();
    await h.tick(5000);
    assert.equal(h.calls.length, 1);
    h.api.setToken("second-session");
    h.render("two");
    await h.saveBook();
    assert.equal(h.calls.length, 2);
    assert.equal(h.events.length, 1);
});

test("a session remount aborts writes, clears timers and suppresses stale success", async (t) => {
    const h = await setup(t);
    const slow = Promise.withResolvers<Response>();
    h.replies.push(
        () => slow.promise,
        async () => response(503),
    );
    await h.saveBook();
    h.state.currentAudiobook = null;
    h.state.currentPodcast = episode("one");
    h.render();
    await h.saveEpisode(true);
    h.render("two");
    assert.ok(h.signals[0].aborted);
    await act(async () => slow.resolve(response()));
    await h.tick(60000);
    assert.equal(h.calls.length, 2);
    assert.equal(h.events.length, 0);
});

test("a 200 response refusing progress is not a successful save", async (t) => {
    const h = await setup(t);
    h.replies.push(async () => Response.json({ success: false }));
    await h.saveBook();
    await h.tick(60000);
    assert.equal(h.events.length, 0);
    await h.saveBook();
    assert.equal(h.events.length, 1);
});

test("a seek to zero while a failed finish waits takes precedence", async (t) => {
    const h = await setup(t);
    const { audioSeekEmitter } = await import("../../lib/audio-seek-emitter");
    h.replies.push(async () => response(503, "5"));
    await h.saveBook(true);
    audioSeekEmitter.emit(0);
    await h.tick(5000);
    assert.deepEqual(h.calls, [
        ["audiobooks/one/progress", 100, 100, true],
        ["audiobooks/one/progress", 0, 100, false],
    ]);
    assert.equal(h.state.currentAudiobook?.progress?.isFinished, false);
});

test("a newer episode position cannot bypass server backoff for the item", async (t) => {
    const h = await setup(t);
    h.state.currentAudiobook = null;
    h.state.currentPodcast = episode("one");
    h.render();
    h.replies.push(async () => response(429, "5"));
    await h.saveEpisode();
    clock.time = 45;
    await h.saveEpisode();
    await h.tick(4999);
    assert.equal(h.calls.length, 1);
    await h.tick(1);
    assert.deepEqual(h.calls[1], [
        "podcasts/show/episodes/one/progress",
        45,
        100,
        false,
    ]);
});

test("an ordinary pause after completion cannot clear the finished flag", async (t) => {
    const h = await setup(t);
    await h.saveBook(true);
    clock.time = 100;
    await h.saveBook();
    assert.equal(h.calls.length, 1);
    clock.time = 4;
    await h.saveBook();
    assert.deepEqual(h.calls[1], ["audiobooks/one/progress", 4, 100, false]);
});

test("the pause after an episode ends cannot save the last reported position", async (t) => {
    const h = await setup(t);
    h.state.currentAudiobook = null;
    h.state.currentPodcast = episode("one");
    h.render();
    let answer = (_: Response) => {};
    h.replies.push(() => new Promise((resolve) => (answer = resolve)));
    // At double speed the last report can be seconds before the end.
    h.noteListened(97);
    const end = {
        kind: "podcast" as const,
        id: "show:one",
        currentTime: 100,
        duration: 100,
    };
    const finish = h.submit({ ...end, isFinished: true });
    const pause = h.submit({ ...end, isFinished: false });
    answer(response());
    assert.deepEqual(await Promise.all([finish, pause]), [true, false]);
    assert.deepEqual(h.calls, [
        ["podcasts/show/episodes/one/progress", 100, 100, true],
    ]);
});

test("a server cooldown longer than the retry budget blocks queued and repeated saves", async (t) => {
    const h = await setup(t);
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    await h.saveBook();
    clock.time = 50;
    await h.saveBook();
    await act(async () => slow.resolve(response(429, "120")));
    await h.tick(119999);
    await h.saveBook();
    assert.equal(h.calls.length, 1);
    await h.tick(1);
    await h.saveBook();
    assert.equal(h.calls.length, 2);
    assert.equal(h.events.length, 1);
});

test("a token rotation between the write and response permits the next position", async (t) => {
    const h = await setup(t);
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    await h.saveBook();
    localStorage.setItem("auth_token", "rotated");
    await act(async () => slow.resolve(response()));
    await h.api.initToken();
    clock.time = 50;
    await h.saveBook();
    assert.equal(h.events.length, 1);
    assert.deepEqual(h.calls[1], ["audiobooks/one/progress", 50, 100, false]);
});

test("an interrupted retry does not block a later save after token rotation", async (t) => {
    const h = await setup(t);
    h.replies.push(async () => response(503));
    await h.saveBook();
    localStorage.setItem("auth_token", "rotated");
    await h.tick(5000);
    await h.api.initToken();
    await h.saveBook();
    assert.equal(h.calls.length, 2);
    assert.equal(h.events.length, 1);
});

test("a manual reset supersedes a pending position retry", async (t) => {
    const h = await setup(t);
    h.replies.push(async () => {
        throw new TypeError("offline");
    });
    await h.saveBook();
    const reset = h.submit({
        kind: "audiobook",
        id: "one",
        currentTime: 0,
        duration: 100,
        isFinished: false,
        intent: "reset",
    });
    await h.tick(3000);
    assert.equal(await reset, true);
    assert.deepEqual(h.calls, [
        ["audiobooks/one/progress", 20, 100, false],
        ["audiobooks/one/progress", "DELETE"],
    ]);
});

test("manual completion wins over the pause it triggers while a save is in flight", async (t) => {
    const h = await setup(t);
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    await h.saveBook();
    const result = h.submit({
        kind: "audiobook",
        id: "one",
        currentTime: 100,
        duration: 100,
        isFinished: true,
        intent: "complete",
    });
    await h.saveBook();
    await act(async () => slow.resolve(response()));
    assert.equal(await result, true);
    assert.deepEqual(h.calls, [
        ["audiobooks/one/progress", 20, 100, false],
        ["audiobooks/one/progress", 100, 100, true],
    ]);
    assert.equal(h.events.length, 1);
});

test("marking an episode complete replaces a pending retry", async (t) => {
    const h = await setup(t);
    h.state.currentAudiobook = null;
    h.state.currentPodcast = episode("one");
    h.render();
    h.replies.push(async () => response(503));
    await h.saveEpisode();
    const result = h.submit({
        kind: "podcast",
        id: "show:one",
        currentTime: 100,
        duration: 100,
        isFinished: true,
        intent: "complete",
    });
    await h.tick(3000);
    assert.equal(await result, true);
    assert.deepEqual(h.calls[1], [
        "podcasts/show/episodes/one/progress",
        100,
        100,
        true,
    ]);
});

test("the player clears only the active book after a successful reset", async (t) => {
    const h = await setup(t);
    const reset = {
        kind: "audiobook",
        id: "one",
        intent: "reset",
        currentTime: 0,
        duration: 100,
        isFinished: false,
    } as const;
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    const pending = h.submit(reset);
    h.state.currentAudiobook = book("two");
    h.render();
    slow.resolve(response());
    assert.equal(await pending, true);
    assert.equal(h.state.currentAudiobook?.id, "two");
    assert.equal(await h.submit({ ...reset, id: "two" }), true);
    assert.equal(h.state.currentAudiobook, null);
});

test("a manual skip ten seconds into a replay saves before the first periodic tick", async (t) => {
    const h = await setup(t);
    h.state.currentPodcast = episode("one");
    h.state.currentAudiobook = null;
    h.render();
    await h.saveEpisode(true);
    h.noteListened(10);
    const saved = await h.submit({
        kind: "podcast",
        id: "show:one",
        currentTime: 10,
        duration: 100,
        isFinished: false,
        intent: "switch",
    });
    assert.equal(saved, true);
    assert.deepEqual(h.calls[1], [
        "podcasts/show/episodes/one/progress",
        10,
        100,
        false,
    ]);
});

test("a fresh reset after restarting the same book clears it again", async (t) => {
    const h = await setup(t);
    const reset = {
        kind: "audiobook",
        id: "one",
        intent: "reset",
        currentTime: 0,
        duration: 100,
        isFinished: false,
    } as const;
    assert.equal(await h.submit(reset), true);
    assert.equal(h.state.currentAudiobook, null);
    h.state.currentAudiobook = book("one");
    h.render();
    const slow = Promise.withResolvers<Response>();
    h.replies.push(() => slow.promise);
    const first = h.submit(reset);
    const duplicate = h.submit(reset);
    await h.saveBook();
    slow.resolve(response());
    assert.deepEqual(await Promise.all([first, duplicate]), [true, true]);
    assert.deepEqual(
        h.calls,
        Array(2).fill(["audiobooks/one/progress", "DELETE"]),
    );
    assert.equal(h.state.currentAudiobook, null);
    assert.equal(h.events.length, 2);
});
