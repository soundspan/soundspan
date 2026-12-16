import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/** Wait for a provider hook to settle through real React and query notifications. */
export async function until(check: () => boolean) {
    for (let i = 0; i < 400; i++) {
        if (check()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Provider state did not settle");
}

/** Mount one provider view with a test-local query client and deterministic teardown. */
export async function mountProviderView<View extends { done: boolean }>(
    t: TestContext,
    useViews: () => View,
) {
    const { createRoot } = await import("react-dom/client");
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const root = createRoot(document.createElement("div"));
    let view!: View;
    function Probe() {
        view = useViews();
        return null;
    }
    const render = async (show = true) =>
        React.act(async () => {
            root.render(
                React.createElement(
                    QueryClientProvider,
                    { client },
                    show ? React.createElement(Probe) : null,
                ),
            );
        });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
    });
    await render();
    return {
        read: () => view,
        render,
        client,
        settled: () => until(() => view.done),
    };
}
