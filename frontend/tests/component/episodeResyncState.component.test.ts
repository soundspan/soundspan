import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
import { createPlaybackStorageKeys } from "../../lib/playbackStorage";

GlobalRegistrator.register({ url: "http://localhost/podcasts" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

/** Progress on the server. Accepted saves and other devices change it. */
let server = { currentTime: 600, progress: 33, isFinished: false };
let acceptSaves = true;
let readShow = async () => {};
const save = mock.fn(
    async (_show: string, _episode: string, currentTime: number) => {
        if (acceptSaves) server = { ...server, currentTime };
        return { success: acceptSaves };
    },
);
const engine = { time: 600 };
mock.module("@/lib/audio-engine/audioPlaybackOrchestratorRuntime", {
    exports: {
        audioEngine: {
            getCurrentTime: () => engine.time,
            getDuration: () => 1800,
        },
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            captureSession: () => () => true,
            getPlaybackState: async () => null,
            savePlaybackState: async () => null,
            updatePodcastProgress: save,
            getPodcast: async () => {
                await readShow();
                return {
                    title: "Show",
                    coverUrl: null,
                    episodes: [
                        {
                            id: "one",
                            title: "One",
                            duration: 1800,
                            progress: { ...server },
                        },
                    ],
                };
            },
        },
    },
});

async function createPlayer() {
    const { createRoot } = await import("react-dom/client");
    const { AudioStateProvider, useAudioState } =
        await import("../../lib/audio-state-context");
    const { AudioPlaybackProvider, usePlaybackStatus } =
        await import("../../lib/audio-playback-context");
    const { AudioControlsProvider, useAudioControls } =
        await import("../../lib/audio-controls-context");
    const { useEpisodeResync } =
        await import("../../components/player/hooks/useEpisodeResync");
    const { useProgressSaveCallbacks } =
        await import("../../components/player/hooks/useProgressPersistence");
    const root = createRoot(document.createElement("div"));
    /** The real state, controls and writer, wired like the player does. */
    const usePlayer = () => {
        const state = useAudioState();
        const controls = useAudioControls();
        const { isPlaying } = usePlaybackStatus();
        const { savePodcastProgress } = useProgressSaveCallbacks({
            currentAudiobook: null,
            currentPodcast: state.currentPodcast,
            isBuffering: false,
            saveProgress: useEpisodeResync({
                ...controls,
                episode: state.currentPodcast,
                isPlaying,
            }),
        });
        return { state, controls, savePodcastProgress };
    };
    const view: { current?: ReturnType<typeof usePlayer> } = {};
    function Probe() {
        view.current = usePlayer();
        return null;
    }
    await act(async () =>
        root.render(
            createElement(
                AudioStateProvider,
                { userId: "one" },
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
    const read = () => {
        assert.ok(view.current);
        return view.current;
    };
    return {
        unmount: () => act(async () => root.unmount()),
        position: () => read().state.currentPodcast?.progress?.currentTime,
        play: () =>
            act(async () =>
                read().controls.playPodcast({
                    id: "show:one",
                    title: "One",
                    podcastTitle: "Show",
                    coverUrl: null,
                    duration: 1800,
                    progress: { ...server, lastPlayedAt: new Date(0) },
                }),
            ),
        pause: () => act(async () => read().controls.pause()),
        seek: (time: number) =>
            act(async () => {
                engine.time = time;
                read().controls.seek(time);
            }),
        savePassively: () => act(async () => read().savePodcastProgress(false)),
    };
}

async function comeBack() {
    await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
    });
}

let player: Awaited<ReturnType<typeof createPlayer>>;
beforeEach(() => {
    localStorage.clear();
    save.mock.resetCalls();
    server = { currentTime: 600, progress: 33, isFinished: false };
    engine.time = 600;
    acceptSaves = true;
    readShow = async () => {};
});
afterEach(() => player.unmount());

async function loadPaused() {
    player = await createPlayer();
    await player.play();
    await player.pause();
}

test("a seek that could not be saved survives a return to the page", async () => {
    await loadPaused();
    acceptSaves = false;
    await player.seek(900);
    await comeBack();
    assert.equal(player.position(), 900);

    server = { ...server, currentTime: 1200 };
    await comeBack();
    assert.equal(player.position(), 1200);
});

test("a finished episode that is replayed here keeps an unsaved seek", async () => {
    server = { currentTime: 1800, progress: 100, isFinished: true };
    await loadPaused();
    assert.equal(player.position(), 0);
    acceptSaves = false;
    await player.seek(300);
    await comeBack();
    assert.equal(player.position(), 300);
});

test("an idle player leaves an episode finished on another device", async () => {
    await loadPaused();
    await player.savePassively();
    const { length } = save.mock.calls;
    server = { currentTime: 1800, progress: 100, isFinished: true };
    await comeBack();
    await player.savePassively();
    assert.equal(player.position(), 600);
    assert.equal(save.mock.callCount(), length);
});

test("a refresh during restoration becomes the known server position", async () => {
    const keys = createPlaybackStorageKeys("one");
    assert.ok(keys.PLAYBACK_TYPE && keys.CURRENT_PODCAST);
    localStorage.setItem(keys.PLAYBACK_TYPE.current, "podcast");
    localStorage.setItem(
        keys.CURRENT_PODCAST.current,
        JSON.stringify({
            id: "show:one",
            title: "One",
            podcastTitle: "Show",
            duration: 1800,
            progress: { currentTime: 60, progress: 3, isFinished: false },
        }),
    );
    const refresh = Promise.withResolvers<void>();
    readShow = () => refresh.promise;
    player = await createPlayer();
    assert.equal(player.position(), 60);
    await act(async () => refresh.resolve());
    assert.equal(player.position(), 600);

    // The server still holds 600, so an unsaved seek here must stay.
    acceptSaves = false;
    await player.seek(60);
    await comeBack();
    assert.equal(player.position(), 60);
});
