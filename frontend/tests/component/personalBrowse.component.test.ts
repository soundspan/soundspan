import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "../../lib/queryKeys";

GlobalRegistrator.register({ url: "http://localhost/explore" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const linked = { enabled: true, available: true, authenticated: true };
let listener: string | null;
let show: boolean;
let account: string;
let signedIn: boolean;
let sharedAccount: boolean;
let preferences: () => Promise<unknown>;
let checking: Promise<void> | undefined;
const calls: { method: string; signal: AbortSignal; id: string | null }[] = [];
let load: (page: string) => Promise<string>;
beforeEach(() => {
    calls.length = 0;
    listener = "a";
    show = true;
    account = "one";
    signedIn = true;
    sharedAccount = false;
    checking = undefined;
    preferences = async () => ({});
    load = async () => listener + "-" + account;
});

async function connection(provider: string, signal: AbortSignal) {
    calls.push({ method: provider, signal, id: listener });
    if (checking) await checking;
    return { ...linked, authenticated: signedIn, sharedAccount };
}
function page(name: string, field: string) {
    return async (signal: AbortSignal) => {
        calls.push({ method: name, signal, id: listener });
        const label = await load(name);
        return { [field]: [{ title: label, name: label }] };
    };
}
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            user: listener ? { id: listener } : null,
            isAuthenticated: !!listener,
            isLoading: false,
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getSettings: async (signal: AbortSignal) => {
                calls.push({ method: "settings", signal, id: listener });
                return preferences();
            },
            getTidalStreamingStatus: (signal: AbortSignal) =>
                connection("tidal", signal),
            getYtMusicStatus: (signal: AbortSignal) =>
                connection("youtube", signal),
            getYtMusicMixes: page("youtube-mixes", "mixes"),
            getTidalHomeShelves: page("home", "shelves"),
            getTidalExploreShelves: page("explore", "shelves"),
            getTidalGenres: page("genres", "genres"),
            getTidalMoods: page("moods", "moods"),
            getTidalMixes: page("tidal-mixes", "mixes"),
        },
    },
});
async function until(done: () => boolean) {
    for (let i = 0; i < 200; i++) {
        if (done()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Browse data did not settle");
}
async function views() {
    const queries = await import("../../hooks/useQueries");
    const { useRefreshProviderStatus } =
        await import("../../hooks/useProviderStatus");
    return function useView() {
        const options = { enabled: show };
        const home = queries.useTidalHomeShelvesQuery(options);
        const explore = queries.useTidalExploreShelvesQuery(options);
        const genres = queries.useTidalGenresQuery(options);
        const moods = queries.useTidalMoodsQuery(options);
        const mixes = queries.useTidalMixesQuery(options);
        const yt = queries.useYtMusicMixesQuery(options);
        return {
            labels: [
                home.data?.[0]?.title,
                explore.data?.[0]?.title,
                genres.data?.[0]?.name,
                moods.data?.[0]?.name,
                mixes.data?.[0]?.title,
                yt.data?.[0]?.title,
            ],
            refresh: useRefreshProviderStatus("youtube"),
            retry: yt.refetch,
            failed: yt.isError,
            missing: [home, explore, genres, moods, mixes, yt].filter(
                (query) => query.isLoadingError,
            ).length,
        };
    };
}
async function mount(t: TestContext) {
    return mountHook(t, await views());
}
async function mountHook<T>(t: TestContext, useView: () => T) {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div"));
    const client = new QueryClient({
        defaultOptions: {
            queries: { retry: false, retryDelay: 0, gcTime: Infinity },
        },
    });
    let view!: T;
    function Probe() {
        view = useView();
        return null;
    }
    const render = () =>
        React.act(async () => {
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
    });
    await render();
    return { client, render, read: () => view };
}
const pages = [
    "home",
    "explore",
    "genres",
    "moods",
    "tidal-mixes",
    "youtube-mixes",
];
const pageCalls = () => calls.filter((call) => pages.includes(call.method));
test("each personal shelf and mix is owned by the active listener with one status read per provider", async (t) => {
    const { render, read } = await mount(t);
    await until(() => read().labels.every((value) => value === "a-one"));
    listener = "b";
    await render();
    assert.equal(read().labels.includes("a-one"), false);
    await until(() => read().labels.every((value) => value === "b-one"));
    assert.equal(pageCalls().length, 12);
    for (const id of ["a", "b"]) {
        for (const provider of ["tidal", "youtube"]) {
            assert.equal(
                calls.filter((c) => c.method === provider && c.id === id)
                    .length,
                1,
            );
        }
    }
    listener = null;
    await render();
    assert.ok(read().labels.every((value) => value === undefined));
});

test("switching listeners cancels six pending requests even if a provider ignores cancellation", async (t) => {
    const pending = Promise.withResolvers<string>();
    load = () => pending.promise;
    const { render, read } = await mount(t);
    await until(() => pageCalls().length === 6);
    const prior = pageCalls();
    load = async () => "current";
    listener = "b";
    await render();
    assert.equal(prior.filter((c) => c.signal?.aborted).length, 6);
    await until(() => read().labels.every((value) => value === "current"));
    await React.act(async () => pending.resolve("retired"));
    assert.ok(read().labels.every((value) => value === "current"));
});

test("disabled and disconnected views cannot fetch or retain private results", async (t) => {
    show = false;
    const { render, read, client } = await mount(t);
    assert.equal(calls.length, 0);
    show = true;
    signedIn = false;
    await render();
    await until(() => calls.length === 2 && !client.isFetching());
    assert.equal(pageCalls().length, 0);
    assert.equal(calls.length, 2);
    signedIn = true;
    await React.act(async () => {
        client.setQueryData(queryKeys.ytMusicStatus("a"), linked);
        client.setQueryData(queryKeys.tidalStreamingStatus("a"), linked);
    });
    await until(() => read().labels.every((value) => value === "a-one"));
    show = false;
    await render();
    assert.ok(read().labels.every((value) => value === undefined));
});

test("TIDAL pages follow a sharing change that another admin made", async (t) => {
    const { client, read } = await mount(t);
    await until(() => read().labels.every((value) => value === "a-one"));
    for (const [mode, label] of [
        [true, "a-shared"],
        [false, "a-one"],
    ] as const) {
        sharedAccount = mode;
        account = mode ? "shared" : "one";
        await React.act(async () => {
            await client.refetchQueries({
                queryKey: queryKeys.tidalStreamingStatus("a"),
            });
        });
        await until(() =>
            read()
                .labels.slice(0, 5)
                .every((value) => value === label),
        );
        assert.equal(read().labels[5], "a-one");
    }
});

test("relinking YouTube Music refreshes only the active account's mixes", async (t) => {
    const { read } = await mount(t);
    await until(() => read().labels.every((value) => value === "a-one"));
    account = "two";
    await React.act(async () => read().refresh());
    await until(() => read().labels[5] === "a-two");
    assert.equal(pageCalls().length, 7);
    assert.deepEqual(read().labels.slice(0, 5), Array(5).fill("a-one"));
});

test("an unavailable personal page supports an explicit retry", async (t) => {
    load = async (page) => {
        if (page === "youtube-mixes") throw new Error("failed");
        return "valid";
    };
    const { read } = await mount(t);
    await until(() => read().failed);
    assert.equal(read().labels[5], undefined);
    load = async () => "recovered";
    await React.act(async () => {
        await read().retry();
    });
    await until(() => read().labels[5] === "recovered");
});

test("a status re-check with an unchanged link reuses warm shelves and mixes", async (t) => {
    const { client, read } = await mount(t);
    await until(() => read().labels.every((value) => value === "a-one"));
    assert.equal(pageCalls().length, 6);
    const next = Promise.withResolvers<void>();
    checking = next.promise;
    let refresh!: Promise<void>;
    await React.act(async () => {
        refresh = client.refetchQueries({
            predicate: ({ queryKey }) => String(queryKey[0]).endsWith("status"),
        });
    });
    await until(() => read().labels.every((value) => value === undefined));
    await React.act(async () => {
        next.resolve();
        await refresh;
    });
    await until(
        () =>
            !client.isFetching() &&
            read().labels.every((value) => value === "a-one"),
    );
    assert.equal(pageCalls().length, 6);
});

test("a link that was seen to drop cannot bring back the earlier account's pages", async (t) => {
    const { client, read } = await mount(t);
    await until(() => read().labels.every((value) => value === "a-one"));
    const recheck = () =>
        React.act(() =>
            client.refetchQueries({
                predicate: ({ queryKey }) =>
                    String(queryKey[0]).endsWith("status"),
            }),
        );
    signedIn = false;
    await recheck();
    await until(() => read().labels.every((value) => value === undefined));
    signedIn = true;
    account = "two";
    await recheck();
    await until(() => read().labels.every((value) => value === "a-two"));
    assert.equal(pageCalls().length, 12);
});

test("YouTube Music hides a warm mix during reconfirmation even when playback stays available", async (t) => {
    const { client, read } = await mount(t);
    await until(() => read().labels[5] === "a-one");
    const next = Promise.withResolvers<void>();
    checking = next.promise;
    signedIn = false;
    let refresh!: Promise<void>;
    await React.act(async () => {
        refresh = client.refetchQueries({
            queryKey: queryKeys.ytMusicStatus("a"),
        });
    });
    await until(() => read().labels[5] === undefined);
    assert.equal(client.isFetching(), 1);
    await React.act(async () => {
        next.resolve();
        await refresh;
    });
    assert.equal(read().labels[5], undefined);
    assert.equal(pageCalls().length, 6);
});

for (const status of [401, 403, 409]) {
    test(`warm private pages disappear on HTTP ${status} and cannot reappear after a failed retry`, async (t) => {
        const { client, read } = await mount(t);
        await until(() => read().labels.every((value) => value === "a-one"));
        load = async () => {
            throw Object.assign(new Error("Denied"), { status });
        };
        await React.act(async () => {
            await client.refetchQueries({ queryKey: ["browse"] });
        });
        await until(() => read().failed);
        assert.equal(pageCalls().length, 12);
        assert.equal(read().labels.filter(Boolean).length, 0);
        assert.equal(read().missing, 6);
        load = async () => {
            throw new Error("Offline");
        };
        await React.act(async () => {
            await read().retry();
        });
        assert.equal(read().labels[5], undefined);
        load = async () => "reconnected";
        await React.act(async () => {
            await read().retry();
        });
        await until(() => read().labels[5] === "reconnected");
    });
}

test("timeouts and provider-only transient failures allow one retry per page", async (t) => {
    const tries = new Map<string, number>();
    load = async (page) => {
        const count = (tries.get(page) ?? 0) + 1;
        tries.set(page, count);
        if (count === 1 || page === "youtube-mixes") {
            throw Object.assign(new Error("Unavailable"), {
                status: { home: 500, explore: 408 }[page] ?? 502,
            });
        }
        return "recovered";
    };
    const { read } = await mount(t);
    await until(() => read().failed);
    assert.equal(pageCalls().length, 12);
    await until(() =>
        read()
            .labels.slice(0, 5)
            .every((value) => value === "recovered"),
    );
});

async function mountPrefs(t: TestContext) {
    const { useUserSettingsExplorePrefs } =
        await import("../../features/explore/hooks/useUserSettingsExplorePrefs");
    return mountHook(t, useUserSettingsExplorePrefs);
}

test("Explore reads only two preference flags per listener and cancels retired settings", async (t) => {
    const old = Promise.withResolvers<unknown>();
    preferences = () => old.promise;
    const { render, read, client } = await mountPrefs(t);
    assert.equal(calls.length, 1);
    const prior = calls[0];
    preferences = async () => ({
        userId: "b",
        showTidalExplore: false,
        displayName: "ignored",
    });
    listener = "b";
    await render();
    assert.equal(prior.signal?.aborted, true);
    await until(() => read().showYtMusicExplore);
    await React.act(async () => old.resolve({ showYtMusicExplore: false }));
    const expected = { showYtMusicExplore: true, showTidalExplore: false };
    assert.deepEqual(read(), expected);
    assert.deepEqual(client.getQueryData(["user-settings", "b"]), expected);
    preferences = async () => ({ showYtMusicExplore: false });
    await React.act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.userSettings() });
    });
    await until(() => read().showTidalExplore);
    listener = null;
    await render();
    assert.deepEqual(read(), {
        showYtMusicExplore: false,
        showTidalExplore: false,
    });
    assert.equal(calls.length, 3);
});

test("Explore hides providers while a different listener's preferences load", async (t) => {
    const { render, read, client } = await mountPrefs(t);
    await until(() => read().showYtMusicExplore && read().showTidalExplore);
    const next = Promise.withResolvers<unknown>();
    preferences = () => next.promise;
    listener = "b";
    await render();
    const hidden = { showYtMusicExplore: false, showTidalExplore: false };
    assert.deepEqual(read(), hidden);
    await React.act(async () =>
        next.resolve({ userId: "a", showYtMusicExplore: true }),
    );
    await until(() => calls.length === 2 && !client.isFetching());
    assert.deepEqual(client.getQueryData(["user-settings", "b"]), hidden);
    assert.deepEqual(read(), hidden);
});

test("malformed settings cannot opt a listener into Explore", async (t) => {
    preferences = async () => ({
        showTidalExplore: "false",
        showYtMusicExplore: null,
    });
    const { read, client } = await mountPrefs(t);
    await until(() => calls.length === 1 && !client.isFetching());
    assert.deepEqual(
        client.getQueriesData({ queryKey: queryKeys.userSettings() })[0]?.[1],
        { showYtMusicExplore: false, showTidalExplore: false },
    );
    assert.deepEqual(read(), {
        showYtMusicExplore: false,
        showTidalExplore: false,
    });
});
