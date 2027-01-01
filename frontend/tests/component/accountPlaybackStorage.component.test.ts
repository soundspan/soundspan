import assert from "node:assert/strict";
import {
    after,
    afterEach,
    beforeEach,
    mock,
    test,
    type TestContext,
} from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, useEffect } from "react";
import { toast } from "sonner";
import { setOfflineLibrary } from "../../lib/deviceLibrary/connection";
import { createPlaybackStorageKeys } from "../../lib/playbackStorage";

GlobalRegistrator.register();
(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const track = {
    id: "owned-track",
    title: "One",
    artist: { name: "Artist" },
    album: { title: "Album" },
    duration: 180,
};
const older = { ...track, id: "older" };
const server = {
    playbackType: "track",
    trackId: track.id,
    queue: [older, track],
    currentIndex: 1,
    currentTime: 48,
    updatedAt: "2026-01-01T00:00:00Z",
};
let session = 0;
const api = {
    captureSession: () => {
        const owner = session;
        return () => owner === session;
    },
    getPlaybackState: mock.fn(
        async (): Promise<Record<string, unknown> | null> => null,
    ),
    getTrack: mock.fn(async () => track),
    getAudiobook: mock.fn(async (): Promise<unknown> => null),
    getPodcast: mock.fn(async (): Promise<unknown> => null),
    getVibeSimilarTracks: mock.fn(async (_id: string) => ({ tracks: [older] })),
    savePlaybackState: mock.fn(async (_data: unknown) => null),
    clearPlaybackState: mock.fn(async () => {}),
    logPlay: async () => null,
};
mock.module("@/lib/api", { exports: { api } });

async function createPlayer() {
    const { createRoot } = await import("react-dom/client");
    const { AudioStateProvider, useAudioState } =
        await import("../../lib/audio-state-context");
    const { AudioPlaybackProvider, usePlaybackProgress, usePlaybackStatus } =
        await import("../../lib/audio-playback-context");
    const { useAudioVolumeMode } =
        await import("../../lib/audio-volume-mode-context");
    const { AudioControlsProvider, useAudioControls } =
        await import("../../lib/audio-controls-context");
    const root = createRoot(document.createElement("div"));
    const usePlayerSnapshot = () => ({
        state: useAudioState(),
        controls: useAudioControls(),
        progress: usePlaybackProgress(),
        status: usePlaybackStatus(),
        output: useAudioVolumeMode(),
    });
    const playerRef: { current?: ReturnType<typeof usePlayerSnapshot> } = {};
    function Probe({ autoMatch }: { autoMatch: boolean }) {
        const snapshot = usePlayerSnapshot();
        playerRef.current = snapshot;
        const { currentTrack, currentIndex, queue } = snapshot.state;
        const { startVibeMode } = snapshot.controls;
        useEffect(() => {
            if (autoMatch && currentTrack && currentIndex === queue.length - 1)
                void startVibeMode({ automatic: true });
        }, [
            autoMatch,
            currentTrack,
            currentIndex,
            queue.length,
            startVibeMode,
        ]);
        return null;
    }
    function read() {
        assert.ok(playerRef.current);
        return playerRef.current;
    }
    async function open(userId: string, autoMatch = false) {
        session++;
        await act(async () =>
            root.render(
                createElement(
                    AudioStateProvider,
                    { userId },
                    createElement(
                        AudioPlaybackProvider,
                        null,
                        createElement(
                            AudioControlsProvider,
                            null,
                            createElement(Probe, { autoMatch }),
                        ),
                    ),
                ),
            ),
        );
    }
    return { open, read, unmount: () => act(async () => root.unmount()) };
}

let player: Awaited<ReturnType<typeof createPlayer>>;
beforeEach(async () => {
    localStorage.clear();
    api.getPlaybackState.mock.mockImplementation(async () => null);
    api.savePlaybackState.mock.mockImplementation(async () => null);
    api.getTrack.mock.mockImplementation(async () => track);
    api.getPodcast.mock.mockImplementation(async () => null);
    api.getAudiobook.mock.mockImplementation(async () => null);
    for (const method of [
        api.getPlaybackState,
        api.getTrack,
        api.getAudiobook,
        api.getPodcast,
        api.getVibeSimilarTracks,
        api.savePlaybackState,
        api.clearPlaybackState,
    ])
        method.mock.resetCalls();
    player = await createPlayer();
});
afterEach(async () => {
    await player.unmount();
});
after(() => GlobalRegistrator.unregister());

test("leaves unowned playback untouched and reads only device output preferences", async () => {
    const unowned = {
        soundspan_queue: JSON.stringify([older, track]),
        soundspan_current_index: "1",
        soundspan_current_track: JSON.stringify(track),
        soundspan_playback_type: "track",
        soundspan_current_audiobook: '{"id":"old-book"}',
        soundspan_current_podcast: '{"id":"old:episode"}',
        soundspan_current_time: "92",
        soundspan_current_time_track_id: track.id,
        soundspan_is_playing: "true",
        soundspan_is_shuffle: "true",
        soundspan_repeat_mode: "one",
        soundspan_last_playback_state_save_at: "9000000000000",
        soundspan_queue_cleared_at: "9000000000000",
    };
    for (const [name, value] of Object.entries(unowned))
        localStorage.setItem(name, value);
    localStorage.setItem("soundspan_volume", "0.37");
    await player.open("listener");
    const { state, progress, status, output } = player.read();
    assert.deepEqual(state.queue, []);
    assert.equal(state.currentTrack, null);
    assert.equal(state.currentIndex, 0);
    assert.equal(state.currentAudiobook, null);
    assert.equal(state.currentPodcast, null);
    assert.equal(progress.currentTime, 0);
    assert.equal(status.isPlaying, false);
    assert.equal(output.volume, 0.37);
    assert.equal(
        api.getAudiobook.mock.callCount() +
            api.getPodcast.mock.callCount() +
            api.savePlaybackState.mock.callCount(),
        0,
    );
    await player.open("another");
    for (const [name, value] of Object.entries(unowned))
        assert.equal(localStorage.getItem(name), value);
});

test("saves the queue and player state under the account that selected them", async () => {
    await player.open("one");
    await act(async () => {
        const { state, output } = player.read();
        state.setQueue([older, track]);
        state.setCurrentTrack(track);
        state.setCurrentIndex(1);
        state.setPlaybackType("track");
        state.setIsShuffle(true);
        state.setShuffleIndices([1, 0]);
        state.setRepeatMode("one");
        output.setVolume(0.22);
    });
    await act(async () => player.read().status.setCurrentTime(33.25));
    await player.open("two");
    assert.deepEqual(player.read().state.queue, []);
    assert.equal(player.read().state.currentTrack, null);
    assert.equal(player.read().progress.currentTime, 0);
    assert.equal(player.read().state.isShuffle, false);
    assert.deepEqual(player.read().state.shuffleIndices, []);
    assert.equal(player.read().state.repeatMode, "off");
    assert.equal(player.read().output.volume, 0.22);
    await player.open("one");
    const { state, progress } = player.read();
    assert.deepEqual(
        state.queue.map((t) => t.id),
        [older.id, track.id],
    );
    assert.equal(state.currentIndex, 1);
    assert.equal(state.currentTrack?.id, track.id);
    assert.equal(progress.currentTime, 33.25);
    assert.equal(state.isShuffle, true);
    assert.deepEqual(state.shuffleIndices, [1, 0]);
    assert.equal(state.repeatMode, "one");
});

test("music played without a server wins over an older server queue", async (t) => {
    t.after(() => setOfflineLibrary(false));
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-02-01") });
    api.getPlaybackState.mock.mockImplementation(async () => server);
    setOfflineLibrary(true);
    await player.open("listener");
    await act(async () => player.read().controls.playTracks([older]));
    assert.equal(api.getPlaybackState.mock.callCount(), 0);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);

    setOfflineLibrary(false);
    await player.open("another");
    await player.open("listener");
    assert.equal(api.getPlaybackState.mock.callCount(), 2);
    assert.equal(player.read().state.currentTrack?.id, older.id);
});

test("restores a server queue and keeps its position on the first save", async () => {
    localStorage.setItem(
        "soundspan_last_playback_state_save_at",
        "9000000000000",
    );
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("listener");
    const { state, progress } = player.read();
    assert.equal(state.currentTrack?.id, track.id);
    assert.equal(state.currentIndex, 1);
    assert.equal(progress.currentTime, server.currentTime);
    assert.ok(api.savePlaybackState.mock.callCount() > 0);
    for (const call of api.savePlaybackState.mock.calls) {
        assert.equal(
            (call.arguments[0] as typeof server).currentTime,
            server.currentTime,
        );
    }
});

test("rapid queue edits write only the final snapshot on page hide", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await player.open("one");
    const key = createPlaybackStorageKeys("one").QUEUE;
    assert.ok(key);
    const write = t.mock.method(localStorage, "setItem");
    const writes = () =>
        write.mock.calls.filter((call) => call.arguments[0] === key.current);
    await act(async () => player.read().state.setQueue([older]));
    await act(async () => player.read().state.setQueue([older, track]));
    assert.equal(writes().length, 0);
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    t.mock.timers.tick(500);
    assert.equal(writes().length, 1);
    assert.deepEqual(JSON.parse(localStorage.getItem(key.current) ?? "null"), [
        older,
        track,
    ]);
});

test("an invalid scoped selection cannot reach the server", async () => {
    const keys = createPlaybackStorageKeys("one");
    assert.ok(
        keys.CURRENT_TRACK &&
            keys.PLAYBACK_TYPE &&
            keys.CURRENT_INDEX &&
            keys.REPEAT_MODE,
    );
    localStorage.setItem(keys.CURRENT_TRACK.current, '{"id":5}');
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "track");
    localStorage.setItem(keys.CURRENT_INDEX.current, "NaN");
    localStorage.setItem(keys.REPEAT_MODE.current, "sometimes");
    await player.open("one");
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    assert.equal(player.read().state.currentTrack, null);
    assert.equal(player.read().state.currentIndex, 0);
    assert.equal(player.read().state.repeatMode, "off");
});

test("an expired session cannot clear a replacement account after a late lookup", async () => {
    const lookup = Promise.withResolvers<typeof track>();
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getTrack.mock.mockImplementation(() => lookup.promise);
    await player.open("one");
    assert.equal(api.getTrack.mock.callCount(), 1);
    api.getPlaybackState.mock.mockImplementation(async () => null);
    await player.open("two");
    await act(async () => lookup.reject({ status: 404 }));
    assert.equal(api.clearPlaybackState.mock.callCount(), 0);
    assert.equal(player.read().state.currentTrack, null);
});

test("an old startup response cannot trigger playback work under a new session", async () => {
    const response = Promise.withResolvers<typeof server>();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    api.getPlaybackState.mock.mockImplementation(async () => null);
    await player.open("two");
    await act(async () => response.resolve(server));
    assert.equal(api.getTrack.mock.callCount(), 0);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    assert.deepEqual(player.read().state.queue, []);
});

test("a missing account never hydrates or saves playback", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("  ");
    assert.equal(api.getPlaybackState.mock.callCount(), 0);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    assert.equal(localStorage.getItem("soundspan_queue"), null);
});

test("a stale page cannot save its track after the session changes", async () => {
    await player.open("one");
    await act(async () => {
        const { state } = player.read();
        state.setCurrentTrack(track);
        state.setPlaybackType("track");
        state.setQueue([track]);
    });
    const saves = api.savePlaybackState.mock.callCount();
    assert.ok(saves > 0);
    session++;
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    assert.equal(api.savePlaybackState.mock.callCount(), saves);
});

test("a temporary track lookup failure preserves saved playback", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getTrack.mock.mockImplementation(async () => {
        throw { status: 503 };
    });
    await player.open("listener");
    assert.equal(api.getTrack.mock.callCount(), 1);
    assert.equal(api.clearPlaybackState.mock.callCount(), 0);
    assert.deepEqual(player.read().state.queue, []);
});

test("restores a provider snapshot without a library lookup", async () => {
    const remote = {
        ...track,
        id: "yt:clip",
        streamSource: "youtube",
        youtubeVideoId: "clip",
    };
    api.getPlaybackState.mock.mockImplementation(async () => ({
        ...server,
        trackId: remote.id,
        queue: [older, remote],
    }));
    await player.open("one");
    assert.equal(api.getTrack.mock.callCount(), 0);
    assert.equal(player.read().state.currentTrack?.id, remote.id);
    assert.equal(player.read().progress.currentTime, 48);
    assert.equal(player.read().state.currentIndex, 1);
});

test("a missing provider item cannot replace the queue or clear server state", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => ({
        ...server,
        trackId: "yt:missing",
    }));
    await player.open("one");
    assert.equal(api.getTrack.mock.callCount(), 0);
    assert.deepEqual(player.read().state.queue, []);
    assert.equal(api.clearPlaybackState.mock.callCount(), 0);
});

test("restores spoken media only from each listener's own server state", async () => {
    const book = {
        id: "book",
        title: "Book",
        author: "Author",
        duration: 160,
        coverUrl: null,
    };
    api.getPlaybackState.mock.mockImplementation(async () => ({
        playbackType: "audiobook",
        audiobookId: book.id,
    }));
    api.getAudiobook.mock.mockImplementation(async () => book);
    await player.open("one");
    assert.equal(player.read().state.currentAudiobook?.id, book.id);
    const podcastId = "show:episode";
    api.getPlaybackState.mock.mockImplementation(async () => ({
        playbackType: "podcast",
        podcastId,
    }));
    api.getPodcast.mock.mockImplementation(async () => ({
        title: "Show",
        coverUrl: null,
        episodes: [{ id: "episode", duration: 54, title: "Episode" }],
    }));
    await player.open("two");
    assert.equal(player.read().state.currentPodcast?.id, podcastId);
    assert.equal(player.read().state.currentAudiobook, null);
    api.getPlaybackState.mock.mockImplementation(async () => null);
    await player.open("three");
    assert.equal(player.read().state.currentPodcast, null);
    assert.equal(player.read().state.currentAudiobook, null);
    assert.equal(api.getPodcast.mock.callCount(), 1);
    assert.equal(api.getAudiobook.mock.callCount(), 1);
});

test("marking a queue clear prevents stale restore only for the signed-in owner", async () => {
    await player.open("one");
    const { controls } = player.read();
    await act(async () => controls.clearQueue());
    assert.equal(api.clearPlaybackState.mock.callCount(), 1);
    assert.equal(localStorage.getItem("soundspan_queue_cleared_at"), null);
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("two");
    assert.equal(player.read().state.currentTrack?.id, track.id);
    const write = mock.method(localStorage, "setItem");
    await act(async () => controls.clearQueue());
    assert.equal(api.clearPlaybackState.mock.callCount(), 1);
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(write.mock.callCount(), 0);
    write.mock.restore();
});

async function joinGroup(t: TestContext) {
    const { listenTogetherSocket: socket } =
        await import("../../lib/listen-together-socket");
    const { setListenTogetherSessionSnapshot: setSession } =
        await import("../../lib/listen-together-session");
    t.mock.getter(socket, "hasActiveGroup", () => true);
    t.mock.getter(socket, "activeGroupId", () => "group");
    t.after(() => setSession(null));
    const playback = {
        isPlaying: false,
        positionMs: 15000,
        serverTime: 0,
        currentIndex: 0,
    };
    const host = (isHost: boolean) =>
        setSession({ groupId: "group", isHost, playback });
    host(true);
    return { socket, host };
}

test("retired controls cannot command a new listener's group", async (t) => {
    const { audioSeekEmitter } = await import("../../lib/audio-seek-emitter");
    await player.open("one");
    const previous = player.read().controls;
    await player.open("two");
    const { socket, host } = await joinGroup(t);
    const play = t.mock.method(socket, "play", async () => {});
    const pause = t.mock.method(socket, "pause", async () => {});
    const seek = t.mock.method(socket, "seek", async (_time: number) => {});
    const seeks: number[] = [];
    t.after(audioSeekEmitter.subscribe((time) => seeks.push(time)));
    const current = player.read().controls;
    host(false);
    await act(async () => {
        previous.resume();
        current.resume();
    });
    host(true);
    await act(async () => {
        previous.pause();
        previous.play();
        previous.seek(10);
        previous.skipForward();
        previous.skipBackward();
        current.pause();
        current.play();
        current.seek(20);
    });
    assert.deepEqual(
        [play, pause, seek].map((fn) => fn.mock.callCount()),
        [1, 1, 1],
    );
    assert.deepEqual(seeks, [15, 20]);
});

const accepted = { acceptedCount: 1, skippedCount: 0, truncated: false };

test("old queue commands cannot change a new group or playback origin", async (t) => {
    const { consumePlaybackAdvanceOrigin } =
        await import("../../lib/audio-engine/playbackAdvanceOrigin");
    await player.open("one");
    const previous = player.read().controls;
    await player.open("two");
    const { socket } = await joinGroup(t);
    const add = t.mock.method(socket, "addToQueue", async () => accepted);
    const next = t.mock.method(socket, "insertNext", async () => accepted);
    const remove = t.mock.method(socket, "removeFromQueue", async () => {});
    consumePlaybackAdvanceOrigin();
    await act(async () => {
        previous.playTrack(track);
        previous.playTracks([track]);
        previous.playNext(track);
        previous.playNow(track);
        previous.addToQueue(track);
        previous.removeFromQueue(0);
    });
    assert.deepEqual(
        [add, next, remove].map((fn) => fn.mock.callCount()),
        [0, 0, 0],
    );
    assert.equal(consumePlaybackAdvanceOrigin(), null);
});

test("a paused episode survives a metadata refresh and ignores progress after timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { buildEpisodeQueueItem } = await import("../../lib/queue-item");
    const episode = buildEpisodeQueueItem({
        podcastId: "show",
        episodeId: "ep",
        title: "Episode",
        podcastTitle: "Show",
        coverUrl: null,
        duration: 600,
    });
    await player.open("one");
    await act(async () => player.read().controls.playTrack(track));
    await act(async () => player.read().state.setQueue([track, episode]));
    const lookup = Promise.withResolvers<unknown>();
    api.getPodcast.mock.mockImplementationOnce(() => lookup.promise);
    await act(async () => player.read().controls.next());
    await act(async () => {
        player.read().controls.pause();
        player.read().state.setCurrentTrack({ ...track, title: "Updated" });
    });
    await act(async () => {
        t.mock.timers.tick(2000);
    });
    assert.equal(player.read().state.currentPodcast?.id, episode.id);
    assert.equal(player.read().status.isPlaying, false);
    await act(async () =>
        lookup.resolve({
            episodes: [{ id: "ep", progress: { currentTime: 80 } }],
        }),
    );
    assert.equal(player.read().progress.currentTime, 0);
    assert.equal(player.read().status.isPlaying, false);
});

test("Listen Together refuses local radio queue changes", async (t) => {
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track, older]));
    await joinGroup(t);
    const { controls, state } = player.read();
    assert.equal(controls.setUpcoming([track]), false);
    assert.deepEqual(player.read().state.queue, state.queue);
});

test("the active listener keeps queue order, insertion and silent adds", async (t) => {
    await player.open("one");
    const { socket } = await joinGroup(t);
    const success = t.mock.method(toast, "success", () => "fixture");
    const add = t.mock.method(socket, "addToQueue", async () => accepted);
    const next = t.mock.method(socket, "insertNext", async () => accepted);
    const controls = player.read().controls;
    await act(async () => {
        controls.playTracks([older, track], 1);
        controls.addToQueue(older, { silent: true });
        controls.playNext(track);
    });
    assert.deepEqual(
        add.mock.calls.map((call) => call.arguments[0]),
        [[{ trackId: track.id }], [{ trackId: older.id }]],
    );
    assert.deepEqual(next.mock.calls[0].arguments[0], [{ trackId: track.id }]);
    assert.deepEqual(
        success.mock.calls.map((call) => call.arguments[0]),
        ['Added "One" to group queue', 'Playing "One" next in group queue'],
    );
});

test("selection and append keep their queue errors for the active listener", async (t) => {
    await player.open("one");
    const { socket } = await joinGroup(t);
    const error = t.mock.method(toast, "error", () => "fixture");
    const add = t.mock.method(socket, "addToQueue", async () => {
        throw new Error();
    });
    const invalid = { ...track, id: " " };
    const controls = player.read().controls;
    await act(async () => {
        controls.playTracks([invalid]);
        controls.addTracksToQueue([invalid]);
        controls.playTracks([track]);
    });
    assert.equal(add.mock.callCount(), 1);
    assert.deepEqual(
        error.mock.calls.map((call) => call.arguments[0]),
        [
            "No valid tracks to add to Listen Together queue",
            "Failed to prepare tracks for Listen Together",
            "Failed to add tracks to Listen Together queue",
        ],
    );
});

test("late queue results cannot show track titles or errors to the next listener", async (t) => {
    await player.open("one");
    const { socket } = await joinGroup(t);
    const success = t.mock.method(toast, "success", () => "fixture");
    const error = t.mock.method(toast, "error", () => "fixture");
    const added = Promise.withResolvers<typeof accepted>();
    const inserted = Promise.withResolvers<typeof accepted>();
    t.mock.method(socket, "addToQueue", () => added.promise);
    t.mock.method(socket, "insertNext", () => inserted.promise);
    player.read().controls.playTrack(track);
    player.read().controls.playNext(track);
    await player.open("two");
    await act(async () => {
        added.resolve(accepted);
        inserted.reject(new Error("previous listener"));
    });
    assert.equal(success.mock.callCount(), 0);
    assert.equal(error.mock.callCount(), 0);
});

test("Match Vibe plays the selected track and builds from that seed", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("one");
    const selected = { ...track, id: "selected" };
    await act(async () => {
        await player.read().controls.startVibeMode({ track: selected });
    });
    const { state } = player.read();
    assert.equal(
        api.getVibeSimilarTracks.mock.calls[0]?.arguments[0],
        selected.id,
    );
    assert.equal(state.currentTrack?.id, selected.id);
    assert.deepEqual(
        state.queue.map((item) => item.id),
        [selected.id, older.id],
    );
    assert.equal(state.vibeMode, true);
});

test("a late vibe lookup cannot replace a newly selected song", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    const response = Promise.withResolvers<{ tracks: (typeof track)[] }>();
    api.getVibeSimilarTracks.mock.mockImplementationOnce(
        () => response.promise,
    );
    await player.open("one");
    const pending = player.read().controls.startVibeMode();
    await act(async () => player.read().controls.playTrack(older));
    await act(async () => {
        response.resolve({ tracks: [track] });
        await pending;
    });
    const { state } = player.read();
    assert.equal(state.currentTrack?.id, older.id);
    assert.deepEqual(
        state.queue.map((item) => item.id),
        [older.id],
    );
    assert.equal(state.vibeMode, false);
});

test("a queue-end effect matches the song rendered in that commit", async () => {
    await player.open("one", true);
    await act(async () => player.read().controls.playTracks([track, older]));
    await act(async () => player.read().controls.next());
    assert.equal(
        api.getVibeSimilarTracks.mock.calls[0]?.arguments[0],
        older.id,
    );
    assert.equal(player.read().state.vibeMode, true);
});

test("playing a menu seed cannot trigger a second automatic match", async () => {
    await player.open("one", true);
    const response = Promise.withResolvers<{ tracks: (typeof track)[] }>();
    api.getVibeSimilarTracks.mock.mockImplementationOnce(
        () => response.promise,
    );
    const { controls } = player.read();
    let pending: ReturnType<typeof controls.startVibeMode> | undefined;
    await act(async () => {
        pending = controls.startVibeMode({ track });
    });
    await act(async () => {
        response.resolve({ tracks: [older] });
        await pending;
    });
    assert.equal(api.getVibeSimilarTracks.mock.callCount(), 1);
    assert.equal(player.read().state.vibeMode, true);
});

test("stopping Vibe discards an outstanding automatic match", async () => {
    await player.open("one");
    await act(async () => {
        await player.read().controls.startVibeMode({ track });
    });
    const response = Promise.withResolvers<{ tracks: (typeof track)[] }>();
    api.getVibeSimilarTracks.mock.mockImplementationOnce(
        () => response.promise,
    );
    const pending = player.read().controls.startVibeMode({ automatic: true });
    await act(async () => player.read().controls.stopVibeMode());
    await act(async () => {
        response.resolve({ tracks: [older] });
        await pending;
    });
    assert.equal(player.read().state.vibeMode, false);
});

test("automatic matching keeps playback measurements for the seed and matches", async () => {
    await player.open("one");
    await act(async () => player.read().controls.playTrack(track));
    const album = {
        ...older.album,
        albumLoudnessLufs: -14,
        albumTruePeakDb: -1,
    };
    api.getVibeSimilarTracks.mock.mockImplementationOnce(async () => ({
        tracks: [{ ...older, loudnessLufs: -18, truePeakDb: 0, album }],
    }));
    await act(async () =>
        player.read().state.setQueue([{ ...track, loudnessLufs: -16 }]),
    );
    await act(async () => {
        await player.read().controls.startVibeMode({ automatic: true });
    });
    const first = player.read().state.queue[0];
    assert.ok(first && first.itemType !== "episode");
    assert.equal(first.loudnessLufs, -16);
    const next = player.read().state.queue[1];
    assert.ok(next && next.itemType !== "episode");
    assert.equal(next.loudnessLufs, -18);
    assert.equal(next.truePeakDb, 0);
    assert.equal(next.album?.albumLoudnessLufs, -14);
    assert.equal(next.album?.albumTruePeakDb, -1);
});

test("automatic matching stays quiet and manual matching reports one result", async (t) => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("one");
    const success = t.mock.method(toast, "success", () => "fixture");
    const error = t.mock.method(toast, "error", () => "fixture");
    await act(async () => {
        await player.read().controls.startVibeMode({ automatic: true });
    });
    assert.equal(success.mock.callCount(), 0);
    await act(async () => {
        await player.read().controls.startVibeMode();
    });
    assert.deepEqual(
        success.mock.calls.map((call) => call.arguments[0]),
        ["Vibe mode on"],
    );
    api.getVibeSimilarTracks.mock.mockImplementationOnce(async () => ({
        tracks: [],
    }));
    await player.read().controls.startVibeMode();
    assert.deepEqual(
        error.mock.calls.map((call) => call.arguments[0]),
        ["Couldn't find matching tracks"],
    );
});

test("failed Vibe requests report status without exposing response details", async (t) => {
    await player.open("one");
    await act(async () => player.read().controls.playTrack(track));
    const { frontendLogger } = await import("../../lib/logger");
    const logger = frontendLogger.child("fixture");
    const logged = t.mock.method(logger, "error", () => {});
    t.mock.method(frontendLogger, "child", () => logger);
    const notice = t.mock.method(toast, "error", () => "fixture");
    for (const automatic of [true, false]) {
        api.getVibeSimilarTracks.mock.mockImplementationOnce(async () => {
            throw Object.assign(new Error("private detail"), { status: 503 });
        });
        await player.read().controls.startVibeMode({ automatic });
        assert.equal(notice.mock.callCount(), automatic ? 0 : 1);
        assert.deepEqual(logged.mock.calls.at(-1)?.arguments, [
            "Failed to match vibe",
            { status: 503 },
        ]);
    }
    assert.deepEqual(
        notice.mock.calls.map((call) => call.arguments[0]),
        ["Failed to match vibe"],
    );
});

test("a group Match Vibe submits one confirmed selection and nothing on cancel", async (t) => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("one");
    const { socket } = await joinGroup(t);
    const add = t.mock.method(socket, "addToQueue", async () => ({
        ...accepted,
        acceptedCount: 2,
    }));
    const success = t.mock.method(toast, "success", () => "fixture");
    const info = t.mock.method(toast, "info", () => "fixture");
    const selected = { ...track, id: "selected" };
    const confirm = installVibePrompt(t);
    const { controls } = player.read();
    await controls.startVibeMode({ track: selected });
    assert.equal(add.mock.callCount(), 0);
    assert.deepEqual(
        info.mock.calls.map((call) => call.arguments[0]),
        ["Match Vibe cancelled"],
    );
    assert.equal(success.mock.callCount(), 0);
    confirm.mock.mockImplementationOnce(() => true);
    await controls.startVibeMode({ track: selected });
    assert.equal(confirm.mock.callCount(), 2);
    assert.deepEqual(
        success.mock.calls.map((call) => call.arguments[0]),
        ["Added 2 tracks to group queue"],
    );
    assert.deepEqual(
        add.mock.calls.map((call) => call.arguments[0]),
        [[selected.id, older.id]],
    );
    assert.equal(player.read().state.currentTrack?.id, track.id);
});

test("a second match cannot hide the acknowledgement of a confirmed group write", async (t) => {
    await player.open("one");
    const { socket } = await joinGroup(t);
    const posted = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<typeof accepted>();
    t.mock.method(socket, "addToQueue", () => {
        posted.resolve();
        return ack.promise;
    });
    const success = t.mock.method(toast, "success", () => "fixture");
    const confirm = installVibePrompt(t);
    confirm.mock.mockImplementationOnce(() => true);
    const { controls } = player.read();
    const first = controls.startVibeMode({ track });
    await posted.promise;
    await controls.startVibeMode({ track: older });
    ack.resolve(accepted);
    assert.deepEqual(await first, { success: true, trackCount: 1 });
    assert.equal(success.mock.callCount(), 1);
});

test("a vibe request cannot follow a listener into a replacement group", async (t) => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    const response = Promise.withResolvers<{ tracks: (typeof track)[] }>();
    api.getVibeSimilarTracks.mock.mockImplementationOnce(
        () => response.promise,
    );
    await player.open("one");
    const { socket } = await joinGroup(t);
    let current = true;
    t.mock.method(socket, "captureMembership", () => () => current);
    const confirm = installVibePrompt(t);
    const pending = player.read().controls.startVibeMode();
    current = false;
    response.resolve({ tracks: [older] });
    await pending;
    assert.equal(confirm.mock.callCount(), 0);
});

function installVibePrompt(t: TestContext) {
    const confirm = mock.fn(() => false);
    Object.defineProperty(window, "confirm", {
        configurable: true,
        value: confirm,
    });
    t.after(() => {
        Reflect.deleteProperty(window, "confirm");
    });
    return confirm;
}

test("a late vibe lookup cannot ask to update a different listener's group", async (t) => {
    const response = Promise.withResolvers<{ tracks: (typeof track)[] }>();
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getVibeSimilarTracks.mock.mockImplementationOnce(
        () => response.promise,
    );
    await player.open("one");
    const pending = player.read().controls.startVibeMode();
    await player.open("two");
    await joinGroup(t);
    const confirm = installVibePrompt(t);
    response.resolve({ tracks: [older] });
    assert.deepEqual(await pending, { success: false, trackCount: 0 });
    assert.equal(confirm.mock.callCount(), 0);
});

test("a late missing track cannot erase a listener’s newer selection", async () => {
    const lookup = Promise.withResolvers<typeof track>();
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getTrack.mock.mockImplementation(() => lookup.promise);
    await player.open("one");
    assert.equal(api.getTrack.mock.callCount(), 1);
    await act(async () => {
        const { state } = player.read();
        state.setCurrentTrack(older);
        state.setPlaybackType("track");
        state.setQueue([older]);
        state.setCurrentIndex(0);
    });
    await act(async () => lookup.reject({ status: 404 }));
    assert.equal(api.clearPlaybackState.mock.callCount(), 0);
    assert.equal(player.read().state.currentTrack?.id, older.id);
});

test("a missing library track is cleared for its active owner", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getTrack.mock.mockImplementation(async () => {
        throw { status: 404 };
    });
    await player.open("listener");
    assert.equal(api.getTrack.mock.callCount(), 1);
    assert.equal(api.clearPlaybackState.mock.callCount(), 1);
});

test("a lookup for a different ID cannot poison the resume position", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getTrack.mock.mockImplementation(async () => older);
    await player.open("one");
    assert.equal(player.read().state.currentTrack, null);
    assert.deepEqual(player.read().state.queue, []);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
});

test("a pending poll cannot restore a track after the listener clears the queue", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const lookup = Promise.withResolvers<typeof track>();
    await player.open("one");
    api.getPlaybackState.mock.mockImplementation(async () => server);
    api.getTrack.mock.mockImplementation(() => lookup.promise);
    await act(async () => {
        t.mock.timers.tick(8000);
        t.mock.timers.tick(30000);
    });
    assert.equal(api.getTrack.mock.callCount(), 1);
    await act(async () => player.read().controls.clearQueue());
    await act(async () => lookup.resolve(track));
    assert.equal(player.read().state.currentTrack, null);
    assert.deepEqual(player.read().state.queue, []);
});

test("a failed poll retries and restores the listener’s next valid server queue", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    await player.open("one");
    api.getPlaybackState.mock.mockImplementationOnce(async () => {
        throw { status: 401 };
    });
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await act(async () => {
        t.mock.timers.tick(8000);
        t.mock.timers.tick(30000);
    });
    assert.equal(api.getTrack.mock.callCount(), 0);
    await act(async () => {
        t.mock.timers.tick(30000);
    });
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(player.read().state.currentIndex, 1);
    assert.equal(player.read().state.queue.length, 2);
    assert.equal(player.read().progress.currentTime, server.currentTime);
    assert.ok(api.savePlaybackState.mock.callCount() > 0);
    for (const call of api.savePlaybackState.mock.calls)
        assert.equal(
            (call.arguments[0] as typeof server).currentTime,
            server.currentTime,
        );
});

test("a poll that turns shuffle on drops the order from before shuffle was off", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    await player.open("one");
    // Edits with shuffle off do not keep the old order up to date.
    await act(async () => {
        const { state } = player.read();
        state.setQueue([older, track]);
        state.setShuffleIndices([1, 0]);
    });
    api.getPlaybackState.mock.mockImplementation(async () => ({
        ...server,
        isShuffle: true,
        updatedAt: "2099-01-01T00:00:00Z",
    }));
    await act(async () => {
        t.mock.timers.tick(8000);
        t.mock.timers.tick(30000);
    });

    const { state } = player.read();
    assert.equal(state.currentTrack?.id, track.id);
    assert.equal(state.isShuffle, true);
    assert.deepEqual(state.shuffleIndices, []);
});

test("a slow startup cannot restart the listener's newer paused selection", async () => {
    const response = Promise.withResolvers<
        typeof server & { isPlaying: boolean }
    >();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    await act(async () => player.read().controls.playTrack(older));
    await act(async () => player.read().controls.pause());
    await act(async () => response.resolve({ ...server, isPlaying: true }));
    assert.equal(player.read().state.currentTrack?.id, older.id);
    assert.equal(player.read().status.isPlaying, false);
});

test("a slow startup cannot restart a cleared player", async () => {
    const response = Promise.withResolvers<
        typeof server & { isPlaying: boolean }
    >();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    await act(async () => player.read().controls.clearQueue());
    await act(async () => response.resolve({ ...server, isPlaying: true }));
    assert.equal(player.read().state.currentTrack, null);
    assert.equal(player.read().status.isPlaying, false);
});

test("hydrates intent and media from one valid server read", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => ({
        ...server,
        isPlaying: true,
    }));
    await player.open("one");
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(player.read().status.isPlaying, true);
    assert.equal(api.getPlaybackState.mock.callCount(), 1);
});

test("missing server media cannot start the player", async () => {
    api.getPlaybackState.mock.mockImplementation(async () => ({
        ...server,
        isPlaying: true,
    }));
    api.getTrack.mock.mockImplementation(async () => {
        throw { status: 503 };
    });
    await player.open("one");
    assert.equal(player.read().state.currentTrack, null);
    assert.equal(player.read().status.isPlaying, false);
});

test("a pause blocks delayed play intent for the same track", async () => {
    const keys = createPlaybackStorageKeys("one");
    assert.ok(keys.CURRENT_TRACK && keys.PLAYBACK_TYPE);
    localStorage.setItem(keys.CURRENT_TRACK.current, JSON.stringify(track));
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "track");
    const response = Promise.withResolvers<
        typeof server & { isPlaying: boolean }
    >();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    await act(async () => player.read().controls.pause());
    await act(async () =>
        response.resolve({
            ...server,
            isPlaying: true,
            updatedAt: "2099-01-01T00:00:00Z",
        }),
    );
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(player.read().status.isPlaying, false);
});

for (const type of ["podcast", "audiobook"] as const) {
    test(`a delayed ${type} progress refresh cannot undo an 80 second seek`, async () => {
        const keys = createPlaybackStorageKeys("one");
        const book = type === "audiobook";
        const key = book ? keys.CURRENT_AUDIOBOOK : keys.CURRENT_PODCAST;
        assert.ok(keys.PLAYBACK_TYPE && key);
        const progress = {
            currentTime: 20,
            progress: 10,
            isFinished: false,
            lastPlayedAt: "2026-01-01T00:00:00Z",
        };
        const media = {
            id: book ? "book" : "show:episode",
            title: "Test",
            author: "Writer",
            duration: 200,
            progress,
            coverUrl: null,
            podcastTitle: "Show",
        };
        localStorage.setItem(keys.PLAYBACK_TYPE.current, type);
        localStorage.setItem(key.current, JSON.stringify(media));
        const detail = Promise.withResolvers<unknown>();
        const getDetail = book ? api.getAudiobook : api.getPodcast;
        getDetail.mock.mockImplementation(() => detail.promise);
        await player.open("one");
        assert.equal(getDetail.mock.callCount(), 1);
        await act(async () => player.read().controls.seek(80));
        assert.equal(player.read().progress.currentTime, 80);
        await act(async () =>
            detail.resolve(
                book
                    ? media
                    : {
                          title: "Show",
                          episodes: [{ ...media, id: "episode" }],
                      },
            ),
        );
        const { state, progress: clock } = player.read();
        assert.equal(clock.currentTime, 80);
        assert.equal(
            (book ? state.currentAudiobook : state.currentPodcast)?.progress
                ?.currentTime,
            80,
        );
    });
}

test("orphaned intent and time cannot start an empty account queue", async () => {
    const keys = createPlaybackStorageKeys("one");
    assert.ok(keys.IS_PLAYING && keys.CURRENT_TIME);
    localStorage.setItem(keys.IS_PLAYING.current, "true");
    localStorage.setItem(keys.CURRENT_TIME.current, "21");
    await player.open("one");
    assert.equal(player.read().status.isPlaying, false);
    assert.equal(player.read().progress.currentTime, 0);
});

test("a newer clear in another tab takes priority over a late startup read", async () => {
    const response = Promise.withResolvers<typeof server>();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    const keys = createPlaybackStorageKeys("one");
    assert.ok(keys.QUEUE_CLEARED_AT && keys.LAST_PLAYBACK_STATE_SAVE_AT);
    const now = String(Date.now());
    localStorage.setItem(keys.QUEUE_CLEARED_AT.current, now);
    localStorage.setItem(keys.LAST_PLAYBACK_STATE_SAVE_AT.current, now);
    await act(async () => response.resolve(server));
    assert.equal(api.getTrack.mock.callCount(), 0);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    assert.deepEqual(player.read().state.queue, []);
});

for (const outcome of ["success", "missing"] as const) {
    test(`newer playback saved in another tab survives a delayed ${outcome} lookup`, async () => {
        const lookup = Promise.withResolvers<typeof track>();
        api.getPlaybackState.mock.mockImplementation(async () => server);
        api.getTrack.mock.mockImplementation(() => lookup.promise);
        await player.open("one");
        assert.equal(api.getTrack.mock.callCount(), 1);
        const key =
            createPlaybackStorageKeys("one").LAST_PLAYBACK_STATE_SAVE_AT;
        assert.ok(key);
        localStorage.setItem(key.current, String(Date.now()));
        await act(async () => {
            if (outcome === "success") lookup.resolve(track);
            else lookup.reject({ status: 404 });
        });
        assert.equal(api.clearPlaybackState.mock.callCount(), 0);
        assert.equal(api.savePlaybackState.mock.callCount(), 0);
        assert.equal(player.read().state.currentTrack, null);
    });
}

test("a paused local selection cannot overwrite the newer server intent during startup", async () => {
    const keys = createPlaybackStorageKeys("one");
    assert.ok(keys.CURRENT_TRACK && keys.PLAYBACK_TYPE && keys.QUEUE);
    localStorage.setItem(keys.CURRENT_TRACK.current, JSON.stringify(track));
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "track");
    localStorage.setItem(keys.QUEUE.current, JSON.stringify([track]));
    const response = Promise.withResolvers<
        typeof server & { isPlaying: boolean }
    >();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    await act(async () =>
        response.resolve({
            ...server,
            isPlaying: true,
            updatedAt: "2099-01-01T00:00:00Z",
        }),
    );
    assert.equal(player.read().status.isPlaying, true);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    await act(async () => player.read().controls.pause());
    assert.ok(api.savePlaybackState.mock.callCount() > 0);
});

for (const { from, isFinished, currentTime, startAt } of [
    { from: "server", isFinished: true, currentTime: 1800, startAt: 0 },
    { from: "server", isFinished: false, currentTime: 700, startAt: 700 },
    { from: "browser", isFinished: true, currentTime: 1800, startAt: 0 },
    { from: "browser", isFinished: false, currentTime: 700, startAt: 700 },
]) {
    const kind = isFinished ? "a finished" : "an unfinished";
    test(`${kind} episode restored from the ${from} loads at ${startAt}`, async () => {
        const episode = {
            title: "Episode",
            duration: 1800,
            coverUrl: null,
            progress: { currentTime, progress: 50, isFinished },
        };
        const podcastId = "show:episode";
        if (from === "server") {
            api.getPlaybackState.mock.mockImplementation(async () => ({
                playbackType: "podcast",
                podcastId,
                currentTime,
            }));
        } else {
            const keys = createPlaybackStorageKeys("one");
            assert.ok(keys.PLAYBACK_TYPE && keys.CURRENT_PODCAST);
            localStorage.setItem(keys.PLAYBACK_TYPE.current, "podcast");
            localStorage.setItem(
                keys.CURRENT_PODCAST.current,
                JSON.stringify({
                    ...episode,
                    id: podcastId,
                    podcastTitle: "Show",
                    progress: { currentTime: 60, progress: 3 },
                }),
            );
        }
        api.getPodcast.mock.mockImplementation(async () => ({
            title: "Show",
            coverUrl: null,
            episodes: [{ ...episode, id: "episode" }],
        }));
        await player.open("one");
        // The next page load starts from the selection that this one stored.
        await player.unmount();
        player = await createPlayer();
        api.getPlaybackState.mock.mockImplementation(async () => null);
        api.getPodcast.mock.mockImplementation(async () => null);
        await player.open("one");

        const { selectPlaybackLoadSource } =
            await import("../../components/player/playbackLoadSource");
        const urls = { getPodcastEpisodeStreamUrl: () => "/episode" };
        const source = selectPlaybackLoadSource(
            player.read().state,
            urls as unknown as Parameters<typeof selectPlaybackLoadSource>[1],
            false,
            0,
        );
        assert.equal(source?.startTime, startAt);
    });
}

test("a spoken progress refresh can complete before a matching server play intent", async () => {
    const keys = createPlaybackStorageKeys("one");
    const book = {
        id: "book",
        title: "Book",
        author: "Writer",
        duration: 200,
        progress: {
            currentTime: 20,
            progress: 10,
            isFinished: false,
            lastPlayedAt: "2026-01-01T00:00:00Z",
        },
    };
    assert.ok(keys.CURRENT_AUDIOBOOK && keys.PLAYBACK_TYPE);
    localStorage.setItem(keys.CURRENT_AUDIOBOOK.current, JSON.stringify(book));
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "audiobook");
    const response = Promise.withResolvers<Record<string, unknown>>();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    const save = Promise.withResolvers<null>();
    api.savePlaybackState.mock.mockImplementation(() => save.promise);
    api.getAudiobook.mock.mockImplementation(async () => book);
    await player.open("one");
    assert.equal(api.getAudiobook.mock.callCount(), 1);
    await act(async () =>
        response.resolve({
            playbackType: "audiobook",
            audiobookId: book.id,
            isPlaying: true,
            updatedAt: "2099-01-01T00:00:00Z",
        }),
    );
    await act(async () => save.resolve(null));
    assert.equal(player.read().status.isPlaying, true);
    assert.equal(player.read().progress.currentTime, 20);
});

test("automatic engine playback keeps a pending pause from the signed-in server", async () => {
    const keys = createPlaybackStorageKeys("one");
    assert.ok(keys.CURRENT_TRACK && keys.PLAYBACK_TYPE && keys.IS_PLAYING);
    localStorage.setItem(keys.CURRENT_TRACK.current, JSON.stringify(track));
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "track");
    localStorage.setItem(keys.IS_PLAYING.current, "true");
    const response = Promise.withResolvers<
        typeof server & { isPlaying: boolean }
    >();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await player.open("one");
    await act(async () => player.read().status.setIsPlayingFromEngine(true));
    assert.equal(player.read().status.isPlaying, true);
    await act(async () =>
        response.resolve({
            ...server,
            isPlaying: false,
            updatedAt: "2099-01-01T00:00:00Z",
        }),
    );
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(player.read().status.isPlaying, false);
});

const lastSave = () =>
    api.savePlaybackState.mock.calls.at(-1)?.arguments[0] as Record<
        string,
        unknown
    >;

test("a used player starts a continued queue at the saved position and keeps its output", async () => {
    await player.open("one");
    await act(async () => {
        player.read().controls.playTracks([older]);
        player.read().state.setRepeatMode("all");
        player.read().output.setVolume(0.22);
    });
    await act(async () => player.read().status.setCurrentTime(9));
    const queue = [track, older, track];
    const selected = player.read().state.playOccurrence;
    await act(async () => {
        const restored = player.read().controls.restoreQueue({
            queue,
            currentIndex: 2,
            position: 87.5,
            isShuffle: true,
            shuffleOrder: [2, 0, 1],
        });
        assert.equal(restored, true);
    });
    const { state, progress, status, output } = player.read();
    assert.deepEqual(state.queue, queue);
    assert.equal(state.playOccurrence, selected + 1);
    assert.equal(state.currentIndex, 2);
    assert.equal(state.currentTrack?.id, track.id);
    assert.equal(progress.currentTime, 87.5);
    assert.equal(status.isPlaying, true);
    assert.deepEqual(state.shuffleIndices, [2, 0, 1]);
    assert.equal(state.repeatMode, "all");
    assert.equal(output.volume, 0.22);
    await act(async () => player.read().controls.pause());
    assert.deepEqual(lastSave().shuffleOrder, [2, 0, 1]);
    assert.equal(lastSave().currentTime, 87.5);
    await act(async () => player.read().controls.next());
    assert.equal(player.read().state.currentIndex, 0);
});

test("another selection before the continued track loads starts at the beginning", async () => {
    await player.open("one");
    await act(async () => {
        const { controls } = player.read();
        controls.restoreQueue({
            queue: [track],
            currentIndex: 0,
            position: 87.5,
            isShuffle: false,
            shuffleOrder: [],
        });
        controls.playTracks([track]);
    });
    await act(async () => player.read().controls.playTracks([older]));
    await act(async () => player.read().controls.playTracks([track]));
    assert.equal(player.read().progress.currentTime, 0);
});

test("continuing the current track leaves the engine position to the load path", async () => {
    const { audioSeekEmitter } = await import("../../lib/audio-seek-emitter");
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track]));
    await act(async () => player.read().controls.pause());
    const seeks: number[] = [];
    const unsubscribe = audioSeekEmitter.subscribe((time) => seeks.push(time));
    await act(async () => {
        player.read().controls.restoreQueue({
            queue: [older, { ...track }],
            currentIndex: 1,
            position: 60,
            isShuffle: false,
            shuffleOrder: [],
        });
    });
    unsubscribe();
    assert.deepEqual(seeks, []);
    assert.equal(player.read().progress.currentTime, 60);
    assert.equal(player.read().status.isPlaying, true);
    assert.equal(player.read().state.currentIndex, 1);
});

test("a group keeps its queue and marks its saves", async () => {
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track]));
    localStorage.setItem("soundspan_listen_together_membership_pending", "1");
    await act(async () => {
        const restored = player.read().controls.restoreQueue({
            queue: [older],
            currentIndex: 0,
            position: 10,
            isShuffle: false,
            shuffleOrder: [],
        });
        assert.equal(restored, false);
    });
    assert.equal(player.read().state.currentTrack?.id, track.id);
    await act(async () => player.read().controls.pause());
    assert.equal(lastSave().listenTogether, true);
    localStorage.removeItem("soundspan_listen_together_membership_pending");
    await act(async () => player.read().controls.play());
    await act(async () => player.read().controls.pause());
    assert.equal("listenTogether" in lastSave(), false);
});

test("a pause during a slow save is saved afterwards with the latest state", async () => {
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track]));
    const slow = Promise.withResolvers<null>();
    api.savePlaybackState.mock.mockImplementation(() => slow.promise);
    await act(async () => player.read().controls.pause());
    await act(async () => player.read().controls.play());
    const started = api.savePlaybackState.mock.callCount();
    await act(async () => player.read().status.setCurrentTime(41));
    await act(async () => player.read().controls.pause());
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    assert.equal(api.savePlaybackState.mock.callCount(), started);
    api.savePlaybackState.mock.mockImplementation(async () => null);
    await act(async () => slow.resolve(null));
    assert.equal(api.savePlaybackState.mock.callCount(), started + 1);
    assert.equal(lastSave().isPlaying, false);
    assert.equal(lastSave().currentTime, 41);
});

test("a queued pause cannot save under the next account", async () => {
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track]));
    const slow = Promise.withResolvers<null>();
    api.savePlaybackState.mock.mockImplementation(() => slow.promise);
    await act(async () => player.read().controls.pause());
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    await player.open("two");
    const saves = api.savePlaybackState.mock.callCount();
    await act(async () => slow.resolve(null));
    assert.equal(api.savePlaybackState.mock.callCount(), saves);
});

test("only selecting an entry starts a new occurrence of the current song", async () => {
    await player.open("one");
    const occurrence = () => player.read().state.playOccurrence;
    await act(async () => player.read().controls.playTracks([older, track]));
    const selected = occurrence();

    await act(async () => player.read().controls.playNext(older));
    await act(async () => player.read().controls.addToQueue(track));
    await act(async () => player.read().controls.moveQueueItem(1, 2));
    await act(async () => player.read().controls.removeFromQueue(3));
    assert.equal(occurrence(), selected);

    await act(async () => player.read().controls.playNow(older));
    assert.equal(player.read().state.currentTrack?.id, older.id);
    assert.equal(player.read().state.currentIndex, 1);
    assert.notEqual(occurrence(), selected);

    const replayed = occurrence();
    await act(async () => player.read().controls.removeFromQueue(0));
    assert.equal(player.read().state.currentIndex, 0);
    assert.equal(occurrence(), replayed);
});

test("moving between entries of one song starts a new occurrence each time", async () => {
    await player.open("one");
    await act(async () =>
        player.read().controls.playTracks([track, track, older, track], 1),
    );
    const moves: Record<string, () => void> = {
        "0 previous": () => player.read().controls.previous(),
        "1 next": () => player.read().controls.next(),
        "3 drawer": () => player.read().controls.playQueueIndex(3),
        "4 play now": () => player.read().controls.playNow(track),
    };
    for (const [name, move] of Object.entries(moves)) {
        const before = player.read().state.playOccurrence;
        await act(async () => player.read().status.setCurrentTime(42));
        await act(async () => move());
        const { state, progress } = player.read();
        assert.equal(state.currentIndex, Number(name[0]), name);
        assert.equal(state.currentTrack?.id, track.id, name);
        assert.equal(state.playOccurrence, before + 1, name);
        assert.equal(progress.currentTime, 0, name);
    }
});

test("Next with repeat one restarts the song as a new occurrence", async () => {
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track, older]));
    await act(async () => player.read().state.setRepeatMode("one"));
    const before = player.read().state.playOccurrence;
    await act(async () => player.read().controls.next());
    // The occurrence alone restarts the source. A pause would race the seek.
    assert.equal(player.read().status.isPlaying, true);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.equal(player.read().status.isPlaying, true);
    assert.equal(player.read().state.currentIndex, 0);
    assert.equal(player.read().state.playOccurrence, before + 1);
    await act(async () => player.read().controls.next());
    assert.equal(player.read().state.currentIndex, 1);
});

test("a group host keeps the occurrence on rewind and starts one on navigation", async (t) => {
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track, track], 0));
    const { socket } = await joinGroup(t);
    t.mock.method(socket, "previous", async () => {});
    t.mock.method(socket, "next", async () => {});
    await act(async () => player.read().status.setCurrentTime(42));
    const playing = player.read().state.playOccurrence;

    await act(async () => player.read().controls.previous());
    assert.equal(player.read().progress.currentTime, 0);
    assert.equal(player.read().state.currentIndex, 0);
    assert.equal(player.read().state.playOccurrence, playing);

    await act(async () => player.read().controls.next());
    assert.equal(player.read().state.currentIndex, 1);
    assert.notEqual(player.read().state.playOccurrence, playing);
});

/** Let the play tracker confirm one second of audible playback. */
async function hearOneSecond(t: TestContext) {
    const { playTracker } = await import("../../lib/audio/playTrackerRuntime");
    const { playOccurrence: occurrence } = player.read().state;
    const selection = {
        trackId: track.id,
        occurrence,
        track: { trackId: track.id },
        durationSec: track.duration,
    };
    const left = {
        type: "left",
        positionSec: null,
        durationSec: null,
    } as const;
    playTracker.select(selection, () => ({ ...left, atMs: Date.now() }));
    const position = (positionSec: number) =>
        playTracker.observe({
            type: "position",
            positionSec,
            atMs: Date.now(),
            durationSec: track.duration,
        });
    position(10);
    t.mock.timers.tick(1000);
    position(11);
    playTracker.select(null, () => ({ ...left, atMs: Date.now() }));
}

test("saves before any confirmed progress report no age", async (t) => {
    t.mock.timers.enable({
        apis: ["Date", "setInterval"],
        now: Date.parse("2026-05-02"),
    });
    await player.open("one");
    await act(async () => player.read().controls.playTracks([track, older]));
    const saves = api.savePlaybackState.mock.callCount();
    await act(async () => t.mock.timers.tick(15_000));
    assert.equal(api.savePlaybackState.mock.callCount(), saves + 1);
    assert.equal(lastSave().isPlaying, true);
    assert.equal(lastSave().lastHeardAgoSeconds, undefined);
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, undefined);

    await hearOneSecond(t);
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, 0);

    // Other music that never sounds does not take over the confirmed time.
    await act(async () => player.read().controls.playTracks([{ ...older }]));
    await pageHide();
    assert.equal(lastSave().isPlaying, true);
    assert.equal(lastSave().lastHeardAgoSeconds, undefined);
});

test("a save reports how long ago this tab played its queue", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    api.getPlaybackState.mock.mockImplementation(async () => server);
    await player.open("one");
    const age = () => lastSave().lastHeardAgoSeconds;
    // The queue was restored, not played here.
    assert.equal(age(), undefined);

    const { controls } = player.read();
    await act(async () => controls.play());
    await hearOneSecond(t);
    t.mock.timers.tick(20_000);
    await act(async () => player.read().controls.pause());
    assert.equal(age(), 0);

    t.mock.timers.tick(3 * 60 * 60 * 1000);
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    assert.equal(age(), 10_800);

    // Editing keeps the queue. Replacing it without any sound does not.
    await act(async () => player.read().controls.addToQueue(older));
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    assert.equal(age(), 10_800);
    await act(async () => player.read().controls.playTracks([{ ...older }]));
    await act(async () => player.read().controls.pause());
    assert.equal(age(), undefined);
});

const pageHide = () =>
    act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });

/** Play [track, older] long enough to count, then pause. */
async function hearQueue(t: TestContext, userId: string) {
    await player.open(userId);
    await act(async () => player.read().controls.playTracks([track, older]));
    await hearOneSecond(t);
    await act(async () => player.read().controls.pause());
}

async function reload(userId: string) {
    await player.unmount();
    player = await createPlayer();
    await player.open(userId);
}

test("a reload and a later page close keep the real age of the paused queue", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    await hearQueue(t, "one");
    t.mock.timers.tick(60_000);
    await reload("one");
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, 60);
    t.mock.timers.tick(2 * 60 * 60 * 1000);
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, 7260);
});

test("a reconnect saves the queue heard offline with its real age", async (t) => {
    t.after(() => setOfflineLibrary(false));
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    setOfflineLibrary(true);
    await hearQueue(t, "one");
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
    t.mock.timers.tick(3_600_000);
    await act(async () => setOfflineLibrary(false));
    assert.equal(api.savePlaybackState.mock.callCount(), 1);
    assert.equal(lastSave().trackId, track.id);
    assert.equal(lastSave().lastHeardAgoSeconds, 3600);
});

for (const { name, saved } of [
    { name: "has no queue for this device", saved: null },
    { name: "already has the same song", saved: server },
])
    test(`a reload saves the paused queue when the server ${name}`, async (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
        api.savePlaybackState.mock.mockImplementation(async () => {
            throw new Error("The page closed before the save arrived");
        });
        await hearQueue(t, "one");
        await act(async () => player.read().status.setCurrentTime(73));
        api.savePlaybackState.mock.mockImplementation(async () => null);
        api.savePlaybackState.mock.resetCalls();
        const response = Promise.withResolvers<typeof saved>();
        api.getPlaybackState.mock.mockImplementation(() => response.promise);
        t.mock.timers.tick(60_000);
        await reload("one");
        assert.equal(api.savePlaybackState.mock.callCount(), 0);

        await act(async () => response.resolve(saved));
        assert.equal(api.savePlaybackState.mock.callCount(), 1);
        const { queue, ...save } = lastSave();
        assert.deepEqual(
            (queue as { id: string }[]).map(({ id }) => id),
            [track.id, older.id],
        );
        assert.equal(save.trackId, track.id);
        assert.equal(save.currentIndex, 0);
        assert.equal(save.currentTime, 73);
        assert.equal(save.isPlaying, false);
        assert.equal(save.lastHeardAgoSeconds, 60);
    });

test("a queue that another tab clears during a reload stays cleared", async (t) => {
    t.mock.timers.enable({
        apis: ["Date", "setTimeout", "setInterval"],
        now: Date.parse("2026-05-02"),
    });
    await hearQueue(t, "one");
    await act(async () => t.mock.timers.tick(300));
    const response = Promise.withResolvers<null>();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    await reload("one");
    api.savePlaybackState.mock.resetCalls();
    api.getPlaybackState.mock.resetCalls();
    const { QUEUE_CLEARED_AT } = createPlaybackStorageKeys("one");
    assert.ok(QUEUE_CLEARED_AT);
    localStorage.setItem(QUEUE_CLEARED_AT.current, String(Date.now()));
    await act(async () => response.resolve(null));
    // Later polls find no server queue either.
    for (let minute = 0; minute < 2; minute++)
        await act(async () => t.mock.timers.tick(60_000));
    assert.ok(api.getPlaybackState.mock.callCount() > 0);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
});

test("a reload in a group does not save the queue as personal playback", async (t) => {
    const { setListenTogetherSessionSnapshot: setSession } =
        await import("../../lib/listen-together-session");
    t.after(() => setSession(null));
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    await hearQueue(t, "one");
    await player.unmount();
    api.savePlaybackState.mock.resetCalls();
    setSession({
        groupId: "group",
        isHost: true,
        playback: {
            isPlaying: false,
            positionMs: 15000,
            serverTime: 0,
            currentIndex: 0,
        },
    });
    const response = Promise.withResolvers<null>();
    api.getPlaybackState.mock.mockImplementation(() => response.promise);
    player = await createPlayer();
    await player.open("one");
    // The group provider clears the marker until it has loaded the membership.
    setSession(null);
    await act(async () => response.resolve(null));
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
});

test("a reload does not save over a server state that it could not read", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    await hearQueue(t, "one");
    api.savePlaybackState.mock.resetCalls();
    api.getPlaybackState.mock.mockImplementation(async () => {
        throw { status: 503 };
    });
    await reload("one");
    assert.equal(player.read().state.currentTrack?.id, track.id);
    assert.equal(api.savePlaybackState.mock.callCount(), 0);
});

test("playback that a browser blocks after a reload keeps the time of the page exit", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    await hearQueue(t, "one");
    await act(async () => player.read().controls.play());
    t.mock.timers.tick(90_000);
    await hearOneSecond(t);
    await pageHide();
    await reload("one");
    // Play is requested, but no engine progress ever arrives.
    await act(async () => player.read().controls.play());
    t.mock.timers.tick(600_000);
    await act(async () => player.read().controls.pause());
    assert.equal(lastSave().lastHeardAgoSeconds, 600);
});

test("a queue stored by another tab does not inherit this tab's time", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    await hearQueue(t, "one");
    await pageHide();
    const { QUEUE } = createPlaybackStorageKeys("one");
    assert.ok(QUEUE);
    // Another tab holds other music in memory and stores its own queue.
    localStorage.setItem(QUEUE.current, JSON.stringify([track]));
    t.mock.timers.tick(30_000);
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, 30);
    localStorage.setItem(QUEUE.current, JSON.stringify([track]));

    // Unmounting this tab writes nothing more, so the other queue is loaded.
    player = await createPlayer();
    await player.open("one");
    assert.equal(player.read().state.queue.length, 1);
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, undefined);
});

test("another account with the same queue does not see the heard time", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-02") });
    await hearQueue(t, "one");
    await player.open("two");
    await act(async () => {
        const { state } = player.read();
        state.setQueue([track, older]);
        state.setCurrentTrack(track);
        state.setPlaybackType("track");
    });
    await pageHide();
    assert.equal(lastSave().trackId, track.id);
    assert.equal(lastSave().lastHeardAgoSeconds, undefined);
    t.mock.timers.tick(45_000);
    await player.open("one");
    await pageHide();
    assert.equal(lastSave().lastHeardAgoSeconds, 45);
});
