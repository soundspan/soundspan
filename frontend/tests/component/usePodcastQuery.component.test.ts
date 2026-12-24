import assert from "node:assert/strict";
import { after, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    focusManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";

GlobalRegistrator.register({ url: "http://localhost/podcasts/show" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

let position = 0;
const getPodcast = mock.fn(async (id: string) => ({ id, position }));
mock.module("@/lib/api", { exports: { api: { getPodcast } } });

/** Render the hook over progress that another page cached moments ago. */
async function mount(t: TestContext) {
    const { queryKeys, usePodcastQuery } =
        await import("../../hooks/useQueries");
    const { createRoot } = await import("react-dom/client");
    // Match the app defaults that keep other queries quiet on focus.
    const client = new QueryClient({
        defaultOptions: {
            queries: { gcTime: Infinity, refetchOnWindowFocus: false },
        },
    });
    client.setQueryData(queryKeys.podcast("show"), {
        id: "show",
        position: 60,
    });
    const node = document.createElement("div");
    const root = createRoot(node);
    function Probe() {
        const { data } = usePodcastQuery("show");
        return React.createElement("p", null, String(data?.position));
    }
    await React.act(async () => {
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(Probe),
            ),
        );
    });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
        focusManager.setFocused(undefined);
    });
    return node;
}

/** The page reads in the background, which takes longer on a busy machine. */
async function waitForText(node: HTMLElement, text: string): Promise<void> {
    for (let tries = 0; node.textContent !== text && tries < 200; tries++)
        await React.act(async () => void (await wait(10)));
    assert.equal(node.textContent, text);
}

test("an open podcast page reads positions that another device saved", async (t) => {
    position = 900;
    const node = await mount(t);
    await waitForText(node, "900");
    assert.equal(getPodcast.mock.callCount(), 1);

    position = 1500;
    await React.act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
    });
    await waitForText(node, "1500");
    assert.equal(getPodcast.mock.callCount(), 2);
});
