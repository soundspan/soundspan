import assert from "node:assert/strict";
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

mock.module("next/navigation", {
    namedExports: { useRouter: () => ({ push: () => undefined }) },
});

mock.module("@/lib/api", {
    namedExports: {
        api: { addTrackToPlaylist: async () => undefined },
    },
});

after(() => GlobalRegistrator.unregister());

beforeEach(() => {
    copied.length = 0;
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
