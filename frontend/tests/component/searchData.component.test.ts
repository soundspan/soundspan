import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { useSearchData } from "../../features/search/hooks/useSearchData";

GlobalRegistrator.register({ url: "http://localhost/search" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const asked: string[] = [];
const library = Promise.withResolvers<object>();
const page = (provider: string, items: object[] = []) => ({
    provider,
    available: true,
    hasMore: false,
    alias: provider === "lastfm" ? { original: "q", canonical: "Q" } : null,
    items,
});
const song = {
    provider: "deezer",
    id: "deezer:1",
    title: "Hit",
    artist: "Artist",
};

mock.module("@/lib/api", {
    exports: {
        api: {
            search: () => library.promise,
            discoverSearch: async () => ({ results: [], aliasInfo: null }),
            discoverSimilarArtists: async () => ({ similarArtists: [] }),
            searchCatalogArtists: async (provider: string) => {
                if (provider === "tidal") throw new Error("late");
                return page(provider);
            },
            searchCatalogAlbums: async (provider: string) =>
                page(provider, provider === "deezer" ? [album] : []),
            searchCatalogSongs: async (provider: string) => {
                asked.push(provider);
                return page(provider, provider === "deezer" ? [song] : []);
            },
        },
    },
});

const album = {
    provider: "deezer",
    id: "deezer:9",
    title: "Record",
    artist: "Artist",
};

const pause = (ms: number) =>
    React.act(
        () => new Promise<void>((resolve) => setTimeout(() => resolve(), ms)),
    );

test("external music waits for the library and leaves the podcast tab", async () => {
    const { createRoot } = await import("react-dom/client");
    const { useSearchData: useData } =
        await import("../../features/search/hooks/useSearchData");
    let latest: ReturnType<typeof useSearchData> | undefined;
    function Probe({
        type,
        query,
    }: {
        type: "all" | "podcasts";
        query: string;
    }) {
        const data = useData({ query, discoverType: type });
        React.useEffect(() => {
            latest = data;
        });
        return null;
    }
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(document.createElement("div"));
    const show = (type: "all" | "podcasts", query = "hit") =>
        React.act(async () =>
            root.render(
                React.createElement(
                    QueryClientProvider,
                    { client },
                    React.createElement(Probe, { type, query }),
                ),
            ),
        );
    const songs = () =>
        latest!.discoverResults.filter((result) => result.type === "track");

    await show("all");
    await pause(20);
    assert.equal(songs().length, 0);
    assert.equal(latest!.catalogAlbums.albums.length, 0);
    assert.equal(latest!.catalogPages.isHolding, true);

    library.resolve({ tracks: [] });
    await pause(20);
    assert.equal(songs().length, 1);
    assert.equal(latest!.catalogAlbums.albums.length, 1);
    assert.equal(latest!.aliasInfo?.canonical, "Q");
    // The songs of a catalog can arrive although its artists do not.
    assert.deepEqual(latest!.artistPages.failedProviders, ["tidal"]);
    assert.deepEqual(latest!.catalogPages.failedProviders, []);

    await show("podcasts");
    await pause(20);
    assert.equal(songs().length, 0);
    assert.equal(latest!.catalogAlbums.albums.length, 0);
    assert.equal(latest!.aliasInfo, null);

    // The catalogs reject longer text. The library still searches for it.
    asked.length = 0;
    await show("all", "x".repeat(201));
    await pause(20);
    assert.deepEqual(asked, []);

    await React.act(async () => root.unmount());
    client.clear();
});
