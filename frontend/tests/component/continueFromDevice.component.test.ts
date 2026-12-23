import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    focusManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";
import { act, createElement } from "react";
import type {
    ContinueItem,
    ContinueLookup,
    ContinueSnapshot,
} from "../../lib/audio/continuePlan";

GlobalRegistrator.register();
(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const LABEL = "Continue from another device";
const group = { isInGroup: false, isLoading: false };
let session = 0;
const lookup = mock.fn(
    async (_signal?: AbortSignal): Promise<ContinueLookup> => ({
        status: "none",
    }),
);
const api = {
    captureSession: () => {
        const owner = session;
        return () => owner === session;
    },
    getPlaybackState: async () => null,
    getPlaybackContinuation: lookup,
    savePlaybackState: async () => null,
    clearPlaybackState: async () => {},
};
mock.module("@/lib/api", { exports: { api } });
mock.module("@/lib/listen-together-context", {
    exports: { useListenTogether: () => ({ ...group }) },
});

function item(
    id: string,
    availability: ContinueItem["availability"] = "available",
): ContinueItem {
    return {
        availability,
        track: {
            id,
            title: `Title ${id}`,
            duration: 200,
            artist: { name: "Artist" },
            album: { title: "Album" },
        },
    };
}

function available(overrides: Partial<ContinueSnapshot> = {}): ContinueLookup {
    return {
        status: "available",
        snapshot: {
            lastPlayedAt: new Date().toISOString(),
            currentIndex: 1,
            currentTime: 83,
            isShuffle: false,
            shuffleOrder: null,
            items: [item("a"), item("b"), item("c")],
            ...overrides,
        },
    };
}

async function openPage(surface: "button" | "home" = "button") {
    const { createRoot } = await import("react-dom/client");
    const { AudioStateProvider, useAudioState } =
        await import("../../lib/audio-state-context");
    const { AudioPlaybackProvider, usePlaybackProgress } =
        await import("../../lib/audio-playback-context");
    const { AudioControlsProvider, useAudioControls } =
        await import("../../lib/audio-controls-context");
    const { ContinueFromDeviceButton } =
        await import("../../components/player/ContinueFromDevice");
    const { ContinueFromDeviceRow } =
        await import("../../features/home/components/ContinueFromDeviceRow");
    const usePlayer = () => ({
        state: useAudioState(),
        controls: useAudioControls(),
        progress: usePlaybackProgress(),
    });
    const player: { current?: ReturnType<typeof usePlayer> } = {};
    function Page() {
        player.current = usePlayer();
        return createElement(
            surface === "home"
                ? ContinueFromDeviceRow
                : ContinueFromDeviceButton,
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient();
    const render = () =>
        act(async () =>
            root.render(
                createElement(
                    QueryClientProvider,
                    { client },
                    createElement(
                        AudioStateProvider,
                        { userId: "listener" },
                        createElement(
                            AudioPlaybackProvider,
                            null,
                            createElement(
                                AudioControlsProvider,
                                null,
                                createElement(Page),
                            ),
                        ),
                    ),
                ),
            ),
        );
    await render();
    return {
        render,
        read: () => {
            assert.ok(player.current);
            return player.current;
        },
        close: async () => {
            await act(async () => root.unmount());
            client.clear();
            host.remove();
        },
    };
}

const text = () => document.body.textContent ?? "";
/**
 * Return booleans to assertions, never elements. A failed assertion on a
 * happy-dom element serializes the whole window until memory runs out.
 */
const hasDialog = () => document.querySelector('[role="dialog"]') !== null;
const hasButton = (name: string) => button(name) !== undefined;
function button(name: string) {
    const found = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === name,
    );
    return found;
}
async function press(name: string) {
    assert.equal(hasButton(name), true, `${name} button`);
    await act(async () => button(name)?.click());
}

let page: Awaited<ReturnType<typeof openPage>>;
beforeEach(async () => {
    localStorage.clear();
    Object.assign(group, { isInGroup: false, isLoading: false });
    lookup.mock.resetCalls();
    lookup.mock.mockImplementation(async () => available());
    page = await openPage();
});
afterEach(() => page.close());
after(() => GlobalRegistrator.unregister());

test("returning to Home shows a queue that became available meanwhile", async (t) => {
    t.after(() => focusManager.setFocused(undefined));
    await page.close();
    lookup.mock.mockImplementation(async () => ({ status: "none" }));
    page = await openPage("home");
    await settleQuery();
    assert.equal(text(), "");
    lookup.mock.mockImplementation(async () => available());
    await act(async () => focusManager.setFocused(false));
    await act(async () => focusManager.setFocused(true));
    await settleQuery();
    assert.match(text(), /Title b · Artist/);
});

test("nothing changes until the listener confirms the shown track and position", async () => {
    assert.equal(lookup.mock.callCount(), 0);
    await press(LABEL);
    assert.match(text(), /Title b/);
    assert.match(text(), /1:23 of 3:20/);
    assert.match(text(), /1 track will follow/);
    assert.deepEqual(page.read().state.queue, []);
    await press("Continue here");
    const { state, progress } = page.read();
    assert.deepEqual(
        state.queue.map((entry) => entry.id),
        ["a", "b", "c"],
    );
    assert.equal(state.currentIndex, 1);
    assert.equal(progress.currentTime, 83);
    assert.equal(hasDialog(), false);
});

test("an open dialog looks up once while the player keeps rendering", async () => {
    await press(LABEL);
    for (let render = 0; render < 5; render += 1) {
        await page.render();
        await act(async () => page.read().controls.updateCurrentTime(render));
    }
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(hasButton("Continue here"), true);
});

test("skipped entries are explained before confirmation", async () => {
    lookup.mock.mockImplementation(async () =>
        available({
            items: [
                item("a", "provider_unavailable"),
                item("b"),
                item("c", "peer_offline"),
            ],
        }),
    );
    await press(LABEL);
    assert.match(
        text(),
        /1 track from a streaming service that is not connected/,
    );
    assert.match(text(), /1 track from a peer that is offline/);
    await press("Continue here");
    assert.equal(page.read().state.queue.length, 1);
    assert.equal(page.read().state.currentIndex, 0);
});

test("an unavailable current track needs an explicit choice of another one", async () => {
    lookup.mock.mockImplementation(async () =>
        available({ items: [item("a"), item("b", "removed"), item("c")] }),
    );
    await press(LABEL);
    assert.match(text(), /This track is no longer in the library/);
    assert.equal(hasButton("Continue here"), false);
    await press("Start with Title c");
    assert.equal(page.read().state.currentTrack?.id, "c");
    assert.equal(page.read().progress.currentTime, 0);
});

test("a queue with nothing playable offers no action", async () => {
    lookup.mock.mockImplementation(async () =>
        available({ items: [item("a", "removed"), item("b", "removed")] }),
    );
    await press(LABEL);
    assert.match(text(), /Nothing in this queue can play here/);
    assert.equal(hasButton("Continue here"), false);
    assert.equal(hasButton("Cancel"), true);
});

for (const [status, message] of [
    ["none", /No recent music queue/],
    ["stale", /more than 24 hours old/],
    ["unsupported", /mixes music with podcast episodes/],
] as const)
    test(`the ${status} state explains itself and leaves playback alone`, async () => {
        lookup.mock.mockImplementation(async () => ({ status }));
        await act(async () =>
            page.read().controls.playTracks([item("x").track]),
        );
        await press(LABEL);
        assert.match(text(), message);
        assert.equal(hasButton("Continue here"), false);
        assert.equal(page.read().state.currentTrack?.id, "x");
    });

test("the offer is unavailable without a server and returns with it", async (t) => {
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    t.after(() => setOfflineLibrary(false));
    const isDisabled = () => button("Continue from another device")?.disabled;
    await act(async () => setOfflineLibrary(true));
    assert.equal(isDisabled(), true);
    await press("Continue from another device");
    assert.equal(hasDialog(), false);
    assert.equal(lookup.mock.callCount(), 0);
    await act(async () => setOfflineLibrary(false));
    assert.equal(isDisabled(), false);
});

test("a failed lookup can be tried again", async () => {
    lookup.mock.mockImplementationOnce(async () => {
        throw new Error("offline");
    });
    await press(LABEL);
    assert.match(text(), /could not be checked/);
    await press("Try again");
    assert.equal(hasButton("Continue here"), true);
});

type Interrupt = (read: typeof page.read) => void;
const interruptions: [string, Interrupt][] = [
    ["Play", (read) => read().controls.play()],
    ["a pause", (read) => read().controls.pause()],
    ["a seek", (read) => read().controls.seek(5)],
    ["a queue edit", (read) => read().controls.addToQueue(item("z").track)],
    ["a queue move", (read) => read().controls.moveQueueItem(1, 2)],
    ["a new session", () => void session++],
];
for (const [name, interrupt] of interruptions) {
    test(`${name} during the lookup cancels it silently`, async () => {
        await act(async () =>
            page
                .read()
                .controls.playTracks(
                    ["x", "y", "w"].map((id) => item(id).track),
                ),
        );
        const response = Promise.withResolvers<ContinueLookup>();
        lookup.mock.mockImplementation(() => response.promise);
        await press(LABEL);
        await act(async () => interrupt(page.read));
        await act(async () => response.resolve(available()));
        assert.equal(hasDialog(), false);
        assert.equal(page.read().state.currentTrack?.id, "x");
    });

    test(`${name} after the lookup cancels the confirmation silently`, async () => {
        await act(async () =>
            page
                .read()
                .controls.playTracks(
                    ["x", "y", "w"].map((id) => item(id).track),
                ),
        );
        await press(LABEL);
        await act(async () => interrupt(page.read));
        await press("Continue here");
        assert.equal(hasDialog(), false);
        assert.equal(page.read().state.currentTrack?.id, "x");
    });
}

test("an automatic advance does not cancel the request", async () => {
    await act(async () =>
        page.read().controls.playTracks([item("x").track, item("y").track]),
    );
    await press(LABEL);
    await act(async () => page.read().controls.advanceQueue(null));
    assert.equal(page.read().state.currentTrack?.id, "y");
    await press("Continue here");
    assert.equal(page.read().state.currentTrack?.id, "b");
});

test("joining a group during the lookup shows one message and keeps the group queue", async () => {
    const response = Promise.withResolvers<ContinueLookup>();
    lookup.mock.mockImplementation(() => response.promise);
    await press(LABEL);
    localStorage.setItem("soundspan_listen_together_membership_pending", "1");
    await act(async () => response.resolve(available()));
    assert.match(text(), /You are in a Listen Together group/);
    assert.equal(hasButton("Continue here"), false);
    assert.deepEqual(page.read().state.queue, []);
});

test("joining a group before confirmation blocks the restore", async () => {
    await press(LABEL);
    localStorage.setItem("soundspan_listen_together_membership_pending", "1");
    await press("Continue here");
    assert.match(text(), /You are in a Listen Together group/);
    assert.deepEqual(page.read().state.queue, []);
});

test("a preview from before a group needs a new lookup after leaving", async () => {
    await press(LABEL);
    assert.equal(hasButton("Continue here"), true);
    group.isInGroup = true;
    await page.render();
    assert.match(text(), /You are in a Listen Together group/);
    const fresh = Promise.withResolvers<ContinueLookup>();
    lookup.mock.mockImplementation(() => fresh.promise);
    group.isInGroup = false;
    await page.render();
    assert.match(text(), /Checking your other devices/);
    assert.equal(hasButton("Continue here"), false);
    await act(async () =>
        fresh.resolve(available({ items: [item("n"), item("m")] })),
    );
    await press("Continue here");
    assert.equal(page.read().state.currentTrack?.id, "m");
});

test("an active group is never looked up and unknown membership waits", async () => {
    group.isLoading = true;
    await page.render();
    await press(LABEL);
    assert.match(text(), /Checking your other devices/);
    assert.equal(lookup.mock.callCount(), 0);
    Object.assign(group, { isInGroup: true, isLoading: false });
    await page.render();
    assert.match(text(), /You are in a Listen Together group/);
    assert.equal(lookup.mock.callCount(), 0);
});

/** The query library publishes results from a timer. */
const settleQuery = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
    });

test("Home shows the row only for an empty player with a queue to continue", async () => {
    await page.close();
    page = await openPage("home");
    await settleQuery();
    assert.match(text(), /Continue from another device/);
    assert.match(text(), /Title b · Artist/);
    assert.deepEqual(page.read().state.queue, []);
    for (let render = 0; render < 5; render += 1) await page.render();
    await settleQuery();
    assert.equal(lookup.mock.callCount(), 1);
    const row = document.querySelector("button");
    row?.focus();
    await act(async () => row?.click());
    assert.equal(hasDialog(), true);
    await press("Cancel");
    assert.equal(document.activeElement === row, true);
    await act(async () => page.read().controls.playTracks([item("x").track]));
    assert.equal(text(), "");

    for (const result of [{ status: "stale" }, { status: "none" }] as const) {
        // Closing the page saves its queue, so clear storage afterwards.
        await page.close();
        localStorage.clear();
        lookup.mock.mockImplementation(async () => result);
        lookup.mock.resetCalls();
        page = await openPage("home");
        await settleQuery();
        assert.equal(lookup.mock.callCount(), 1);
        assert.equal(text(), "");
    }
});
