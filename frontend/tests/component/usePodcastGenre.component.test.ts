import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    QueryClient,
    QueryClientProvider,
    onlineManager,
} from "@tanstack/react-query";

GlobalRegistrator.register({ url: "http://localhost/podcasts/genre/1303" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const calls: { offset: number; signal: AbortSignal }[] = [];
let block = false;
const getPodcastsByGenrePaginated = async (
    genre: number,
    size: number,
    offset: number,
    signal: AbortSignal,
) => {
    assert.equal(genre, 1303);
    assert.equal(size, 20);
    calls.push({ offset, signal });
    if (block) {
        return new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
            }),
        );
    }
    return Array.from({ length: size }, (_, index) => ({
        title: "Test",
        id: String(offset + index + 1),
    }));
};
mock.module("@/lib/api", { exports: { api: { getPodcastsByGenrePaginated } } });
beforeEach(() => {
    calls.length = 0;
    block = false;
});

function captureObservers(t: TestContext) {
    const callbacks: (() => void)[] = [];
    const original = globalThis.IntersectionObserver;
    class Observer extends original {
        constructor(callback: IntersectionObserverCallback) {
            super(callback);
            callbacks.push(() =>
                callback(
                    [{ isIntersecting: true } as IntersectionObserverEntry],
                    this,
                ),
            );
        }
        override observe() {}
    }
    globalThis.IntersectionObserver = Observer;
    t.after(() => {
        globalThis.IntersectionObserver = original;
    });
    return callbacks;
}

async function waitFor(predicate: () => boolean) {
    for (let n = 0; n < 50; n++) {
        if (predicate()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Genre state did not settle");
}

async function mount(t: TestContext) {
    const { usePodcastGenre } =
        await import("../../features/podcast/hooks/usePodcastGenre");
    const { createRoot } = await import("react-dom/client");
    const entries = captureObservers(t);
    const client = new QueryClient({
        defaultOptions: { queries: { gcTime: Infinity } },
    });
    const node = document.createElement("div");
    const root = createRoot(node);
    function Probe() {
        const { shows, end, isPaused } = usePodcastGenre(1303);
        return React.createElement(
            "div",
            { ref: end },
            isPaused ? "paused" : String(shows.length),
        );
    }
    const unmount = () => React.act(async () => root.unmount());
    t.after(async () => {
        await unmount();
        client.clear();
    });
    await React.act(async () => {
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(Probe),
            ),
        );
    });
    if (onlineManager.isOnline())
        await waitFor(() => node.textContent === "20" && entries.length > 0);
    return {
        entries,
        unmount,
        count: () => Number(node.textContent),
        text: () => node.textContent,
    };
}

test("an offline genre stays paused until the connection returns", async (t) => {
    const online = onlineManager.isOnline();
    onlineManager.setOnline(false);
    t.after(() => onlineManager.setOnline(online));
    const { text, entries, count } = await mount(t);
    assert.equal(text(), "paused");
    assert.equal(entries.length, 0);
    assert.equal(calls.length, 0);
    await React.act(async () => onlineManager.setOnline(true));
    await waitFor(() => count() === 20);
    assert.equal(calls.length, 1);
});

test("a fast page retires pending callbacks from the previous sentinel", async (t) => {
    const { entries, count } = await mount(t);
    const stale = entries[0];
    await React.act(async () => stale());
    await waitFor(() => count() === 40);
    await React.act(async () => stale());
    await wait(0);
    assert.deepEqual(
        calls.map((call) => call.offset),
        [0, 20],
    );
    assert.notEqual(entries.at(-1), stale);
});

test("a queued intersection after unmount cannot request another page", async (t) => {
    const { entries, unmount } = await mount(t);
    await unmount();
    entries[0]();
    await wait(0);
    assert.deepEqual(
        calls.map((c) => c.offset),
        [0],
    );
});

test("a second observation shares the in-flight page and leaving aborts it", async (t) => {
    const { entries, unmount } = await mount(t);
    block = true;
    await React.act(async () => {
        entries[0]();
        entries[0]();
    });
    await waitFor(() => calls.length >= 2);
    assert.deepEqual(
        calls.map((c) => c.offset),
        [0, 20],
    );
    assert.equal(calls[1].signal.aborted, false);
    await unmount();
    assert.equal(calls[1].signal.aborted, true);
});

test("even full pages stop at the backend discovery limit", async (t) => {
    const { entries, count } = await mount(t);
    for (let page = 1; page < 10; page++) {
        await React.act(async () => {
            entries.at(-1)!();
        });
        await waitFor(() => count() === (page + 1) * 20);
    }
    assert.equal(count(), 200);
    assert.deepEqual(
        calls.map((c) => c.offset),
        [0, 20, 40, 60, 80, 100, 120, 140, 160, 180],
    );
    entries.at(-1)!();
    await wait(0);
    assert.equal(calls.length, 10);
});
