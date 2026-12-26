import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import React from "react";
import type { TrackOverflowMenu } from "../../components/ui/TrackOverflowMenu";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    installTrackOverflowHarness,
    trackOverflowIcon,
} from "../trackOverflowHarness";

GlobalRegistrator.register();
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const copied: string[] = [];
const playTrack = mock.fn();
const startVibeMode = mock.fn(async (_options: unknown) => ({
    success: true,
    trackCount: 10,
}));

type Toast = {
    message: string;
    options?: { action: { label: string; onClick: () => void } };
};
const toasts: Toast[] = [];
const errors: string[] = [];
const preference = {
    signal: "clear",
    isKnown: true,
    isSupported: true,
    failure: null as Error | null,
    isSessionCurrent: true,
    ids: [] as string[],
    saved: [] as string[],
};

mock.module("lucide-react", {
    namedExports: {
        EllipsisVertical: trackOverflowIcon,
        Link: trackOverflowIcon,
        ListEnd: trackOverflowIcon,
        ListPlus: trackOverflowIcon,
        Map: trackOverflowIcon,
        Plus: trackOverflowIcon,
        Share2: trackOverflowIcon,
        User: trackOverflowIcon,
        Disc3: trackOverflowIcon,
        AudioWaveform: trackOverflowIcon,
        Radio: trackOverflowIcon,
        ThumbsDown: trackOverflowIcon,
    },
});

installTrackOverflowHarness(mock, {
    useAudioControls: () => ({
        playNext: () => undefined,
        addToQueue: () => undefined,
        playTrack,
        startVibeMode,
    }),
    useAudioState: () => ({ playbackType: "track", currentTrack: null }),
});

// sonner ships separate CJS and ESM builds, and the component loads the CJS one.
const { toast } = createRequire(import.meta.url)(
    "sonner",
) as typeof import("sonner");
mock.method(toast, "success", (message: string, options?: Toast["options"]) =>
    toasts.push({ message, options }),
);
mock.method(toast, "error", (message: string) => errors.push(message));

mock.module("@/hooks/useTrackPreference", {
    namedExports: {
        buildPreferenceMetadata: () => undefined,
        useTrackPreference: (id: string) => {
            preference.ids.push(id);
            return {
                preference: preference.isKnown ? {} : null,
                signal: preference.signal,
                readPreference: () => ({
                    updatedAt: preference.saved.length,
                }),
                isSaving: false,
                setSignal: async (signal: string) => {
                    if (preference.failure) throw preference.failure;
                    return {
                        signal: preference.isSupported ? signal : "clear",
                        updatedAt: preference.saved.push(signal),
                    };
                },
            };
        },
    },
});

mock.module("next/navigation", {
    namedExports: { useRouter: () => ({ push: () => undefined }) },
});

mock.module("@/lib/api", {
    namedExports: {
        api: {
            addTrackToPlaylist: async () => undefined,
            captureSession: () => () => preference.isSessionCurrent,
        },
    },
});

after(() => GlobalRegistrator.unregister());

beforeEach(() => {
    copied.length = 0;
    toasts.length = 0;
    errors.length = 0;
    Object.assign(preference, {
        signal: "clear",
        isKnown: true,
        isSupported: true,
        failure: null,
        isSessionCurrent: true,
        ids: [],
        saved: [],
    });
    playTrack.mock.resetCalls();
    startVibeMode.mock.resetCalls();
    Object.defineProperty(window.navigator, "clipboard", {
        configurable: true,
        value: {
            writeText: (text: string) => {
                copied.push(text);
                return Promise.resolve();
            },
        },
    });
    window.location.href = "http://localhost/search";
});

const localTrack = {
    id: "track-1",
    title: "Test Track",
    artist: { name: "Test Artist", id: "artist-1" },
    album: { title: "Test Album", id: "album-1" },
    duration: 240,
};

type MenuProps = React.ComponentProps<typeof TrackOverflowMenu>;

async function openMenu(t: TestContext, props: Partial<MenuProps> = {}) {
    const { TrackOverflowMenu } =
        await import("../../components/ui/TrackOverflowMenu");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    t.after(async () => {
        await React.act(async () => root.unmount());
        container.remove();
    });
    await React.act(async () => {
        root.render(
            React.createElement(TrackOverflowMenu, {
                track: localTrack,
                ...props,
            }),
        );
    });
    const trigger = container.querySelector<HTMLButtonElement>(
        '[aria-haspopup="menu"][aria-label="Track actions"]',
    );
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.ok(!container.querySelector('[data-testid="playlist-selector"]'));
    await React.act(async () => trigger.click());
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    return container;
}

function menuItem(container: HTMLElement, title: string) {
    return container.querySelector<HTMLButtonElement>(
        `[role="menuitem"][title="${title}"]`,
    );
}

test("Match Vibe passes the menu track once without queuing it separately", async (t) => {
    const container = await openMenu(t);
    assert.ok(menuItem(container, "Play next"));
    const action = menuItem(container, "Match Vibe");
    assert.ok(action);
    await React.act(async () => action.click());
    assert.equal(playTrack.mock.callCount(), 0);
    assert.deepEqual(
        startVibeMode.mock.calls.map((call) => call.arguments),
        [[{ track: localTrack }]],
    );
    assert.ok(!container.querySelector('[role="menu"]'));
});

test("the open menu respects disabled actions, styles and ordered slots", async (t) => {
    const { TrackMenuButton } =
        await import("../../components/ui/TrackOverflowMenu");
    const extra = (label: string) =>
        React.createElement(TrackMenuButton, {
            label,
            icon: null,
            onClick: () => {},
        });
    const container = await openMenu(t, {
        showPlayNext: false,
        showMatchVibe: false,
        className: "custom-container",
        triggerClassName: "custom-trigger",
        extraItemsBefore: extra("Before"),
        extraItemsAfter: extra("After"),
    });
    assert.ok(container.querySelector(".custom-container .custom-trigger"));
    const labels = Array.from(
        container.querySelectorAll('[role="menuitem"]'),
        (item) => item.textContent,
    );
    assert.equal(labels[0], "Before");
    assert.equal(labels.at(-1), "After");
    assert.ok(labels.includes("Add to queue"));
    assert.ok(!labels.includes("Play next"));
    assert.ok(!labels.includes("Match Vibe"));
});

test("copies an album link for a local track", async (t) => {
    const container = await openMenu(t);
    const item = menuItem(container, "Copy link to song");
    assert.ok(item);
    await React.act(async () => item.click());
    assert.deepEqual(copied, ["http://localhost/album/album-1?track=track-1"]);
});

test("remote tracks offer neither copy nor local vibe actions", async (t) => {
    const container = await openMenu(t, {
        track: { ...localTrack, streamSource: "youtube" },
    });
    assert.ok(!menuItem(container, "Copy link to song"));
    assert.ok(!menuItem(container, "Match Vibe"));
});

test("tracks without an album id hide the copy action", async (t) => {
    const container = await openMenu(t, {
        track: { ...localTrack, album: { title: "Test Album" } },
    });
    assert.ok(!menuItem(container, "Copy link to song"));
});

const DISLIKE = "Don't recommend this song";
const ALLOW = "Recommend this song again";

async function choose(container: HTMLElement, title: string) {
    const item = menuItem(container, title);
    assert.ok(item);
    await React.act(async () => {
        item.click();
        // Let the save and its toast finish.
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(!container.querySelector('[role="menu"]'));
}

for (const before of ["clear", "thumbs_up"]) {
    test(`a dislike can be undone and restores "${before}"`, async (t) => {
        preference.signal = before;
        const container = await openMenu(t);
        await choose(container, DISLIKE);
        assert.deepEqual(preference.saved, ["thumbs_down"]);
        assert.equal(toasts[0].message, "Test Track will not be recommended");
        const action = toasts[0].options?.action;
        assert.equal(action?.label, "Undo");
        await React.act(async () => action?.onClick());
        assert.deepEqual(preference.saved, ["thumbs_down", before]);
    });
}

test("a disliked song can be recommended again", async (t) => {
    preference.signal = "thumbs_down";
    const container = await openMenu(t);
    assert.ok(!menuItem(container, DISLIKE));
    await choose(container, ALLOW);
    assert.deepEqual(preference.saved, ["clear"]);
    assert.equal(toasts[0].message, "Test Track can be recommended again");
});

test("a failed dislike says so and offers no undo", async (t) => {
    preference.failure = new Error("offline");
    await choose(await openMenu(t), DISLIKE);
    assert.deepEqual(errors, [
        "Could not change recommendations for Test Track",
    ]);
    assert.equal(toasts.length, 0);
});

test("a server that stores no dislike is not reported as a success", async (t) => {
    preference.isSupported = false;
    await choose(await openMenu(t), DISLIKE);
    assert.equal(errors.length, 1);
    assert.equal(toasts.length, 0);
});

test("a streaming song is named by its service, a file by its own id", async (t) => {
    const streamed = {
        ...localTrack,
        id: "mb-group-1",
        streamSource: "tidal" as const,
        tidalTrackId: 7,
    };
    await openMenu(t, { track: streamed });
    await openMenu(t, { track: { ...streamed, filePath: "song.flac" } });
    assert.deepEqual([...new Set(preference.ids)], ["tidal:7", "mb-group-1"]);
});

test("an undo after a sign-out changes nothing", async (t) => {
    await choose(await openMenu(t), DISLIKE);
    preference.isSessionCurrent = false;
    await React.act(async () => toasts[0].options?.action.onClick());
    assert.deepEqual(preference.saved, ["thumbs_down"]);
});

test("an undo keeps a choice that was made after the dislike", async (t) => {
    await choose(await openMenu(t), DISLIKE);
    preference.saved.push("thumbs_up");
    await React.act(async () => toasts[0].options?.action.onClick());
    assert.deepEqual(preference.saved, ["thumbs_down", "thumbs_up"]);
});

test("the dislike waits until the stored signal is known", async (t) => {
    preference.isKnown = false;
    const container = await openMenu(t);
    assert.equal(menuItem(container, DISLIKE)?.disabled, true);
});

test("the dislike uses the preference id and can be left out", async (t) => {
    await openMenu(t, { preferenceTrackId: "tidal:7" });
    assert.deepEqual([...new Set(preference.ids)], ["tidal:7"]);
    const container = await openMenu(t, { showRecommendation: false });
    assert.ok(!menuItem(container, DISLIKE));
});
