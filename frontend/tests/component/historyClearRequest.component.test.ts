import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    environmentManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";

GlobalRegistrator.register({ url: "http://localhost/my-history" });
environmentManager.setIsServer(() => false);
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const auth = { user: { id: "alice" }, isAuthenticated: true };
mock.module("@/lib/auth-context", { namedExports: { useAuth: () => auth } });

const originalFetch = globalThis.fetch;
after(() => {
    globalThis.fetch = originalFetch;
    GlobalRegistrator.unregister();
});

const flush = () =>
    React.act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

/** A server whose first history read is slow and answers from before the clear. */
function stubServer() {
    const reads: string[] = [];
    const slowAnswers: Array<() => void> = [];
    let cleared = false;
    const answer = (url: string, isCleared: boolean) =>
        url.includes("/statistics")
            ? { totals: { plays: isCleared ? 0 : 1 } }
            : isCleared
              ? []
              : [{ id: "deleted-play" }];
    globalThis.fetch = (async (input: RequestInfo | URL, init) => {
        const url = String(input);
        if (init?.method === "DELETE") {
            cleared = true;
            return Response.json({ deletedCount: 1 });
        }
        reads.push(url);
        if (cleared) return Response.json(answer(url, true));
        return new Promise<Response>((resolve) =>
            slowAnswers.push(() => resolve(Response.json(answer(url, false)))),
        );
    }) as typeof fetch;
    return { reads, finishSlowReads: () => slowAnswers.forEach((go) => go()) };
}

test("a clear during a slow read never brings deleted plays back", async () => {
    const { useClearPlayHistory, useListeningStatistics, useRecentPlays } =
        await import("../../features/history/hooks/usePlayHistory");
    const { createRoot } = await import("react-dom/client");
    const server = stubServer();
    const shown: { recent?: unknown; statistics?: unknown } = {};
    let clear: () => Promise<unknown> = async () => undefined;
    function Probe() {
        shown.recent = useRecentPlays().data;
        shown.statistics = useListeningStatistics({ period: "30d" }).data;
        const { mutateAsync } = useClearPlayHistory();
        clear = () => mutateAsync("all");
        return null;
    }
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(document.createElement("div"));
    await React.act(async () =>
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(Probe),
            ),
        ),
    );
    await flush();
    assert.equal(server.reads.length, 2);

    await React.act(async () => clear());
    server.finishSlowReads();
    await flush();

    assert.equal(server.reads.length, 4);
    assert.deepEqual(shown.recent, []);
    assert.deepEqual(shown.statistics, { totals: { plays: 0 } });
    await React.act(async () => root.unmount());
    client.clear();
});
