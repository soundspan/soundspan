import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
    CatalogPage,
    CatalogProvider,
    CatalogSong,
} from "../../lib/api/catalogSearch";
import type { CatalogSongs } from "../../features/search/hooks/useCatalogSongs";

GlobalRegistrator.register({ url: "http://localhost/search" });
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Reply = CatalogPage<CatalogSong>;
type Answer = (page: number) => Promise<Reply>;

function reply(
    provider: CatalogProvider,
    titles: string[],
    hasMore = false,
): Reply {
    return {
        provider,
        available: true,
        hasMore,
        alias: null,
        items: titles.map((title) => ({
            provider,
            id: `${provider}:${title}`,
            title,
            artist: "Artist",
            album: null,
            durationSec: null,
            image: null,
            isrc: null,
            mbid: null,
            listeners: null,
        })),
    };
}

const none =
    (provider: CatalogProvider): Answer =>
    async () => ({ ...reply(provider, []), available: false });
const answers = {} as Record<CatalogProvider, Answer>;
const requests: string[] = [];

mock.module("@/lib/api", {
    namedExports: {
        api: {
            searchCatalogSongs: (
                provider: CatalogProvider,
                _query: string,
                page: number,
            ) => {
                requests.push(`${provider}:${page}`);
                return answers[provider](page);
            },
        },
    },
});

let unmount = () => undefined as void;

beforeEach(() => {
    requests.length = 0;
    for (const provider of ["deezer", "tidal", "youtube", "lastfm"] as const)
        answers[provider] = none(provider);
});
afterEach(() => unmount());
after(() => GlobalRegistrator.unregister());

const pause = (ms: number) =>
    React.act(
        () => new Promise<void>((resolve) => setTimeout(() => resolve(), ms)),
    );

async function search(): Promise<() => CatalogSongs> {
    const { createRoot } = await import("react-dom/client");
    const { useCatalogSongs } =
        await import("../../features/search/hooks/useCatalogSongs");
    let latest: CatalogSongs | undefined;
    function Probe() {
        const result = useCatalogSongs("query", true);
        React.useEffect(() => {
            latest = result;
        });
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
    unmount = () => {
        React.act(() => root.unmount());
        client.clear();
    };
    return () => latest!;
}

const names = (result: CatalogSongs) => result.songs.map((song) => song.name);

test("shows the first answer while a slow catalog is still searching", async () => {
    let answerSlow: (page: Reply) => void = () => undefined;
    answers.deezer = async (page) =>
        reply("deezer", page === 1 ? ["Fast"] : [], page === 1);
    answers.lastfm = () =>
        new Promise((resolve) => {
            answerSlow = resolve;
        });

    const read = await search();
    await pause(20);
    assert.deepEqual(names(read()), []);
    requests.length = 0;
    await React.act(async () => read().loadMore());
    assert.deepEqual(requests, []);

    await pause(400);
    assert.deepEqual(names(read()), ["Fast"]);
    assert.equal(read().isSearching, true);

    answerSlow(reply("lastfm", ["Slow", "Fast"]));
    await pause(20);
    assert.deepEqual(names(read()), ["Fast", "Slow"]);
    assert.equal(read().isSearching, false);
});

test("loads the next page only from catalogs that have one", async () => {
    answers.deezer = async (page) =>
        reply("deezer", [`Deezer ${page}`], page < 2);
    answers.tidal = async () => reply("tidal", ["Tidal 1"]);

    const read = await search();
    await pause(20);
    requests.length = 0;
    await React.act(async () => read().loadMore());
    await pause(20);

    assert.deepEqual(requests, ["deezer:2"]);
    assert.equal(names(read()).includes("Deezer 2"), true);
    assert.equal(read().hasMore, false);
});

test("loading more never hides the songs on screen", async () => {
    let answerPage: (page: Reply) => void = () => undefined;
    answers.deezer = async (page) =>
        page === 1
            ? reply("deezer", ["First"], true)
            : new Promise((resolve) => {
                  answerPage = resolve;
              });
    const read = await search();
    await pause(20);

    await React.act(async () => read().loadMore());
    await pause(5);
    assert.equal(read().isLoadingMore, true);
    assert.deepEqual(names(read()), ["First"]);

    answerPage(reply("deezer", ["Second"]));
    await pause(20);
    assert.deepEqual(names(read()), ["First", "Second"]);
});

test("a failed catalog is named and never hides the others", async () => {
    answers.deezer = async () => reply("deezer", ["Kept"]);
    answers.tidal = async () => {
        throw new Error("down");
    };

    const read = await search();
    await pause(20);

    assert.deepEqual(names(read()), ["Kept"]);
    assert.deepEqual(read().failedProviders, ["tidal"]);
});

test("a failed later page ends that catalog instead of repeating", async () => {
    answers.deezer = async (page) => {
        if (page > 1) throw new Error("quota");
        return reply("deezer", ["One"], true);
    };

    const read = await search();
    await pause(20);
    await React.act(async () => read().loadMore());
    await pause(20);

    assert.equal(read().hasMore, false);
    assert.deepEqual(names(read()), ["One"]);
    requests.length = 0;
    await React.act(async () => read().loadMore());
    assert.deepEqual(requests, []);
});
