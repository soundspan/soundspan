import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Queue rows follow the shuffle order, and their actions use queue indexes. */

const song = (id: string) => ({
    id,
    title: `Song ${id}`,
    duration: 180,
    artist: { name: "Artist" },
    album: { title: "Album", coverArt: null },
});
const queue = ["a", "b", "c", "d", "e"].map(song);

const state = {
    queue,
    currentTrack: queue[4],
    currentIndex: 4,
    isShuffle: true,
    shuffleIndices: [] as number[],
    setShuffleIndices: (order: number[]) => {
        state.shuffleIndices = order;
    },
};
const calls: Array<[string, ...number[]]> = [];
const record =
    (name: string) =>
    (...args: number[]) => {
        calls.push([name, ...args]);
    };

mock.module("@/lib/audio-context", {
    namedExports: {
        useAudioState: () => ({ ...state }),
        useAudioControls: () => ({
            playQueueIndex: record("play"),
            removeFromQueue: record("remove"),
            moveQueueItem: record("moveInQueue"),
            clearQueue: () => undefined,
        }),
    },
});
mock.module("@/lib/auth-context", {
    namedExports: { useAuth: () => ({ isAuthenticated: true }) },
});
mock.module("@/lib/toast-context", {
    namedExports: {
        useToast: () => ({
            toast: { success: () => undefined, info: () => undefined },
        }),
    },
});
mock.module("@/lib/listen-together-context", {
    namedExports: { useListenTogether: () => ({ isInGroup: false }) },
});
mock.module("@/lib/api", {
    namedExports: { api: { getCoverArtUrl: (url: string) => url } },
});
mock.module("next/navigation", {
    namedExports: { useRouter: () => ({ push: () => undefined }) },
});
mock.module("@/components/player/ContinueFromDevice", {
    namedExports: { ContinueFromDeviceButton: () => null },
});
mock.module("@/components/player/TrackPreferenceButtons", {
    namedExports: { TrackPreferenceButtons: () => null },
});
mock.module("@/hooks/useTrackPreference", {
    namedExports: { buildPreferenceMetadata: () => ({}) },
});
mock.module("@/components/ui/TrackOverflowMenu", {
    namedExports: {
        TrackOverflowMenu: (props: { extraItemsAfter?: React.ReactNode }) =>
            React.createElement("div", null, props.extraItemsAfter),
        TrackMenuButton: (props: {
            label: string;
            onClick: (event: React.MouseEvent) => void;
        }) =>
            React.createElement("button", {
                title: props.label,
                onClick: props.onClick,
            }),
    },
});

let unmount = async () => undefined as void;

async function renderPage() {
    const { createRoot } = await import("react-dom/client");
    const { default: QueuePage } = await import("../../app/queue/page");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = () =>
        React.act(async () => root.render(React.createElement(QueuePage)));
    await render();
    unmount = async () => {
        await React.act(async () => root.unmount());
        container.remove();
    };

    const section = (name: string) =>
        [...container.querySelectorAll("section")].find((element) =>
            element.textContent?.includes(name),
        );
    const titles = (name: string) =>
        [...(section(name)?.querySelectorAll("h3") ?? [])].map(
            (heading) => heading.textContent,
        );
    const rows = () => [
        ...container.querySelectorAll<HTMLElement>("[data-queue-dnd-row]"),
    ];
    const button = (row: number, title: string) => {
        const found = rows()[row]?.querySelector<HTMLButtonElement>(
            `button[title="${title}"]`,
        );
        assert.ok(found, `row ${row} has no "${title}" button`);
        return found;
    };
    const click = async (row: number, title: string) => {
        await React.act(async () => button(row, title).click());
        await render();
    };
    return { titles, rows, button, click, render };
}

beforeEach(() => {
    calls.length = 0;
    state.isShuffle = true;
    state.currentIndex = 4;
    state.currentTrack = queue[4];
    // Played c. Now e. Next a, d, b.
    state.shuffleIndices = [2, 4, 0, 3, 1];
});
afterEach(() => unmount());
after(() => GlobalRegistrator.unregister());

test("the lists show what plays next and what has played under shuffle", async () => {
    const page = await renderPage();

    assert.deepEqual(page.titles("Next Up (3)"), [
        "Song a",
        "Song d",
        "Song b",
    ]);
    assert.deepEqual(page.titles("Previously Played (1)"), ["Song c"]);
});

test("play and remove act on the song of the row under shuffle", async () => {
    const page = await renderPage();

    await page.click(1, "Play now");
    await page.click(2, "Remove from queue");

    assert.deepEqual(calls, [
        ["play", 3],
        ["remove", 1],
    ]);
});

test("the arrows change what plays next under shuffle", async () => {
    const page = await renderPage();
    assert.equal(page.button(0, "Move up").disabled, true);
    assert.equal(page.button(2, "Move down").disabled, true);

    await page.click(2, "Move up");
    assert.deepEqual(page.titles("Next Up"), ["Song a", "Song b", "Song d"]);
    await page.click(0, "Move down");

    assert.deepEqual(page.titles("Next Up"), ["Song b", "Song a", "Song d"]);
    assert.deepEqual(state.shuffleIndices, [2, 4, 1, 0, 3]);
    assert.deepEqual(calls, []);
});

test("a drop changes what plays next under shuffle", async () => {
    const page = await renderPage();
    const fire = (target: Element, type: string) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(event, {
            clientY: 0,
            dataTransfer: { setData() {}, setDragImage() {} },
        });
        return React.act(async () => void target.dispatchEvent(event));
    };

    // The rows have no height here, so a drop lands after the hovered row.
    await fire(page.button(0, "Drag to reorder"), "dragstart");
    await fire(page.rows()[2], "drop");
    await page.render();

    assert.deepEqual(page.titles("Next Up"), ["Song d", "Song b", "Song a"]);
    assert.deepEqual(calls, []);
});

test("without shuffle the rows keep list order and move in the queue", async () => {
    state.isShuffle = false;
    state.currentIndex = 1;
    state.currentTrack = queue[1];
    const page = await renderPage();

    assert.deepEqual(page.titles("Next Up"), ["Song c", "Song d", "Song e"]);
    assert.deepEqual(page.titles("Previously Played"), ["Song a"]);
    await page.click(2, "Move up");
    await page.click(1, "Play now");
    await page.click(0, "Remove from queue");

    assert.deepEqual(calls, [
        ["moveInQueue", 4, 3],
        ["play", 3],
        ["remove", 2],
    ]);
    assert.deepEqual(state.shuffleIndices, [2, 4, 0, 3, 1]);
});
