import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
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
    savePlaybackState: mock.fn(async (_data: unknown) => null),
    clearPlaybackState: mock.fn(async () => {}),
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
    function Probe() {
        playerRef.current = usePlayerSnapshot();
        return null;
    }
    function read() {
        assert.ok(playerRef.current);
        return playerRef.current;
    }
    async function open(userId: string) {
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
                            createElement(Probe),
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
        state.setRepeatMode("one");
        output.setVolume(0.22);
    });
    await act(async () => player.read().status.setCurrentTime(33.25));
    await player.open("two");
    assert.deepEqual(player.read().state.queue, []);
    assert.equal(player.read().state.currentTrack, null);
    assert.equal(player.read().progress.currentTime, 0);
    assert.equal(player.read().state.isShuffle, false);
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
    assert.equal(state.repeatMode, "one");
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
    await act(async () => player.read().controls.pause());
    assert.ok(api.savePlaybackState.mock.callCount() > 0);
});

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
