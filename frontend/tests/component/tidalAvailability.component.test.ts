import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "../../lib/queryKeys";
import type { Album, AlbumSource } from "../../features/album/types";
import type { Artist } from "../../features/artist/types";

GlobalRegistrator.register({ url: "http://localhost/library" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const ready = {
    enabled: true,
    available: true,
    authenticated: true,
    credentialsConfigured: true,
};
const disconnected = { ...ready, authenticated: false };
const first = { id: 101, title: "First", artist: "T", duration: 255 };
const second = { ...first, id: 102 };
const track = { id: "same", title: "Song", duration: 0 };
const album: Album = {
    id: "record",
    title: "Album",
    artist: { id: "artist", name: "Artist" },
    tracks: [track],
};
const artist: Artist = {
    id: "",
    mbid: "artist",
    name: "Artist",
    topTracks: [
        {
            id: "owned",
            title: "Owned",
            album: { id: "a", title: "Local" },
            duration: 200,
        },
        { ...track, album: { id: "", title: "Unknown Album" } },
    ],
};
type Input = {
    title: string;
    artist: string;
    albumTitle?: string;
    isrc?: string;
    duration?: number;
};
type Call = { tracks: Input[]; signal: AbortSignal };
const statuses: AbortSignal[] = [];
const homeSignals: AbortSignal[] = [];
let loadHome: () => Promise<{
    shelves: { title: string; contents: never[] }[];
}>;
const mappings: AbortSignal[] = [];
const batches: Call[] = [];
const warnings: unknown[][] = [];
let account: string | null;
let sessionVersion = 0;
let verification = "https://link.tidal.com";
let deviceOverrides: Record<string, unknown> = {};
let disconnect: () => Promise<{ success: boolean }>;
let poll: () => Promise<{ status: string; username?: string }>;
let status: () => Promise<unknown>;
let persisted: () => Promise<unknown[]>;
let batch: (input: Input[]) => Promise<unknown[]>;
let currentAlbum: Album;
let source: AlbumSource;
let currentArtist: Artist | null;

function reset() {
    statuses.length = mappings.length = batches.length = warnings.length = 0;
    account = "listener-a";
    verification = "https://link.tidal.com";
    deviceOverrides = {};
    homeSignals.length = 0;
    loadHome = async () => ({ shelves: [] });
    disconnect = async () => {
        status = async () => disconnected;
        return { success: true };
    };
    poll = async () => {
        status = async () => ready;
        return { status: "success", username: "test user" };
    };
    status = async () => ready;
    persisted = async () => [];
    batch = async (input) => input.map(() => first);
    currentAlbum = album;
    currentArtist = null;
    source = "library";
}
beforeEach(reset);
const log = (...args: unknown[]) => warnings.push(args);
mock.module("@/lib/logger", {
    exports: {
        frontendLogger: {
            error: log,
            child: () => ({ warn: log, error: log }),
        },
    },
});
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            user: account ? { id: account } : null,
            isAuthenticated: !!account,
            isLoading: false,
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            captureSession: () => {
                const initial = account;
                const version = sessionVersion;
                return () => account === initial && sessionVersion === version;
            },
            getTidalStreamingStatus: (signal: AbortSignal) => {
                statuses.push(signal);
                return status();
            },
            clearTidalStreamingAuth: () => disconnect(),
            initiateTidalAuth: async () => ({
                verification_uri: verification,
                expires_in: 60,
                interval: 1,
                user_code: "fixture",
                device_code: "test-code",
                ...deviceOverrides,
            }),
            pollTidalAuth: () => poll(),
            getYtMusicStatus: async () => disconnected,
            getTidalHomeShelves: (signal: AbortSignal) => {
                homeSignals.push(signal);
                return loadHome();
            },
            getSettings: async () => ({ showTidalExplore: true }),
            getAlbumMappings: async (_id: string, signal: AbortSignal) => {
                mappings.push(signal);
                return { mappings: await persisted() };
            },
            matchTidalBatch: async (tracks: Input[], signal: AbortSignal) => {
                batches.push({ tracks, signal });
                return { matches: await batch(tracks) };
            },
        },
    },
});

async function until(predicate: () => boolean) {
    for (let i = 0; i < 500; i++) {
        if (predicate()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Provider state did not settle");
}

async function hooks() {
    const { useTidalGapFill } =
        await import("../../features/album/hooks/useTidalGapFill");
    const { useTidalTopTracks } =
        await import("../../features/artist/hooks/useTidalTopTracks");
    const { useRemoteProviderConnections } =
        await import("../../hooks/useRemoteProviderConnections");
    const { useTidalExploreEnabled } =
        await import("../../features/explore/hooks/useTidalExploreEnabled");
    const { useTidalHomeShelvesQuery } = await import("../../hooks/useQueries");
    return function useViews() {
        const a = useTidalGapFill(currentAlbum, source);
        const b = useTidalTopTracks(currentArtist);
        const library = useRemoteProviderConnections();
        const explore = useTidalExploreEnabled();
        const home = useTidalHomeShelvesQuery({
            enabled: explore.showTidalExplore,
        });
        return { a, b, library, explore, home: home.data };
    };
}

const settings = {
    playbackQuality: "high",
    loudnessMode: "off",
    shareOnlinePresence: false,
    shareListeningStatus: false,
    wifiOnly: false,
    offlineEnabled: false,
    maxCacheSizeMb: 1,
    showYtMusicExplore: true,
    showTidalExplore: true,
    ytMusicQuality: "HIGH",
    tidalStreamingQuality: "HIGH",
} as const;
async function mount(t: TestContext, withCard = false) {
    const useViews = await hooks();
    const { createRoot } = await import("react-dom/client");
    const card = withCard
        ? (
              await import("../../features/settings/components/sections/TidalStreamingSection")
          ).TidalStreamingCard
        : null;
    const node = document.createElement("div");
    const root = createRoot(node);
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    let view!: ReturnType<typeof useViews>;
    function Probe() {
        view = useViews();
        return card
            ? React.createElement(card, { settings, onUpdate: () => {} })
            : null;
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
    const settled = () =>
        until(
            () =>
                view.a.isStatusResolved &&
                view.b.isStatusResolved &&
                !view.a.isMatching &&
                !view.b.isMatching,
        );
    return { node, client, render, settled, read: () => view };
}

test("album, artist, library and Explore share one in-flight status for this listener", async (t) => {
    const delayed = Promise.withResolvers<typeof ready>();
    status = () => delayed.promise;
    currentArtist = artist;
    const { read, settled } = await mount(t);
    assert.equal(read().a.isStatusResolved, false);
    assert.equal(read().explore.showTidalExplore, false);
    assert.equal(statuses.length, 1);
    delayed.resolve(ready);
    await settled();
    assert.equal(read().library.tidal, true);
    assert.equal(read().explore.showTidalExplore, true);
    assert.equal(read().b.matchCount, 1);
    assert.equal(read().b.enrichedTopTracks?.[0].streamSource, undefined);
    assert.equal(read().b.enrichedTopTracks?.[1].tidalTrackId, 101);
    assert.equal(read().b.enrichedTopTracks?.[1].duration, 255);
    assert.deepEqual(
        batches.map((call) => call.tracks.length),
        [1, 1],
    );
    assert.equal(statuses.length, 1);
});

test("discovery matches local-looking entries and retains unmatched tracks", async (t) => {
    source = "discovery";
    currentAlbum = {
        ...album,
        tracks: [
            { ...track, filePath: "/music/test.flac" },
            { ...track, id: "other", duration: 211 },
        ],
    };
    batch = async () => [first, null];
    const { settled, read } = await mount(t);
    await settled();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].tracks.length, 2);
    assert.equal(read().a.matchCount, 1);
    assert.equal(read().a.enrichedTracks?.[0].streamSource, "tidal");
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 101);
    assert.equal(read().a.enrichedTracks?.[0].duration, 255);
    assert.equal(read().a.enrichedTracks?.[1].streamSource, undefined);
});

test("listener replacement drops matches immediately and ignores late status", async (t) => {
    const delayed = Promise.withResolvers<typeof ready>();
    status = () => delayed.promise;
    const { render, read, settled } = await mount(t);
    account = "listener-b";
    status = async () => disconnected;
    await render();
    assert.equal(statuses[0]?.aborted, true);
    delayed.resolve(ready);
    await settled();
    assert.equal(read().a.tidalAvailable, false);
    assert.equal(read().b.tidalAvailable, false);
    assert.equal(read().library.tidal, false);
    assert.equal(read().explore.showTidalExplore, false);
    assert.equal(batches.length, 0);
    assert.equal(statuses.length, 2);
});

test("logout aborts a pending batch and leaves no provider data for the next account", async (t) => {
    const late = Promise.withResolvers<unknown[]>();
    batch = () => late.promise;
    const { render, read, settled, client } = await mount(t);
    await until(() => batches.length > 0);
    account = null;
    client.clear();
    await render();
    assert.equal(batches[0].signal?.aborted, true);
    assert.equal(read().a.isMatching, false);
    assert.equal(read().a.tidalAvailable, false);
    assert.equal(statuses.length, 1);
    late.resolve([first]);
    account = "listener-b";
    batch = async () => [second];
    await render();
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 102);
    assert.equal(batches.length, 2);
});

test("album changes abort persisted lookup before it can start a batch", async (t) => {
    const late = Promise.withResolvers<unknown[]>();
    persisted = () => late.promise;
    const { render, read, settled } = await mount(t);
    await until(() => mappings.length === 1);
    currentAlbum = { ...album, id: "another" };
    persisted = async () => [
        {
            trackId: "same",
            stale: false,
            trackTidal: { tidalId: 103, duration: 230 },
        },
    ];
    await render();
    assert.equal(mappings[0]?.aborted, true);
    late.resolve([]);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 103);
    assert.equal(batches.length, 0);
});

test("same album updates respect local files, current metadata and persisted eligibility", async (t) => {
    const item = {
        trackId: "same",
        stale: false,
        trackTidal: { tidalId: 104, duration: 227 },
    };
    persisted = async () => [
        item,
        { ...item, trackId: "local" },
        { ...item, trackId: "absent" },
    ];
    currentAlbum = {
        ...album,
        tracks: [track, { ...track, id: "local", filePath: "music.flac" }],
    };
    const { render, read, settled } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 1);
    assert.equal(read().a.enrichedTracks?.[1].streamSource, undefined);
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 104);
    persisted = async () => [{ ...item, stale: true }];
    currentAlbum = { ...album, tracks: [{ ...track, title: "Updated" }] };
    await render();
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 101);
    assert.equal(batches[0].tracks[0].title, "Updated");
});

test("negative status and failure are short-lived and healthy reads share the longer TTL", async (t) => {
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    status = async () => {
        throw new Error("private upstream detail");
    };
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.tidalAvailable, false);
    assert.equal(read().a.isStatusResolved, true);
    assert.equal(batches.length, 0);
    async function revisit(elapsed: number) {
        await render(false);
        now += elapsed;
        await render();
        await settled();
    }
    status = async () => ready;
    await revisit(4_999);
    assert.equal(statuses.length, 1);
    await revisit(1);
    await until(() => read().a.matchCount === 1);
    await revisit(59_999);
    assert.equal(statuses.length, 2);
    assert.equal(batches.length, 1);
    await revisit(1);
    assert.equal(statuses.length, 3);
    assert.equal(JSON.stringify(warnings).includes("private"), false);
});

test("a malformed authenticated flag cannot start matching", async (t) => {
    status = async () => ({ ...ready, authenticated: "false" });
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(read().a.tidalAvailable, false);
    assert.equal(read().library.tidal, false);
    assert.equal(read().explore.showTidalExplore, false);
    assert.equal(batches.length, 0);
});

test("more than 50 misses use ordered batches with at most one request active", async (t) => {
    currentAlbum = {
        ...album,
        tracks: Array.from({ length: 101 }, (_, i) => ({
            ...track,
            id: String(i),
            title: String(i),
        })),
    };
    let active = 0,
        peak = 0;
    batch = async (input) => {
        peak = Math.max(peak, ++active);
        await wait(1);
        active--;
        return input.map((entry) => ({
            ...first,
            id: Number(entry.title) + 1,
        }));
    };
    const { read, settled } = await mount(t);
    await settled();
    assert.deepEqual(
        batches.map((call) => call.tracks.length),
        [50, 50, 1],
    );
    assert.equal(peak, 1);
    assert.equal(read().a.matchCount, 101);
    assert.equal(read().a.enrichedTracks?.at(-1)?.tidalTrackId, 101);
});

test("batch failures retain valid persisted matches, avoid raw errors and retry on revisit", async (t) => {
    currentAlbum = { ...album, tracks: [track, { ...track, id: "other" }] };
    persisted = async () => [
        {
            trackId: "same",
            stale: false,
            trackTidal: { tidalId: 103, duration: 230 },
        },
    ];
    batch = async () => {
        throw new Error("private failure");
    };
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 1);
    assert.ok(warnings.length);
    assert.equal(JSON.stringify(warnings).includes("private"), false);
    batch = async () => [second];
    await render(false);
    await render();
    await until(() => read().a.matchCount === 2);
    assert.equal(batches.length, 2);
});

async function press(node: HTMLElement, label: string) {
    const button = Array.from(node.querySelectorAll("button")).find(
        (b) => b.textContent === label,
    );
    assert.ok(button, "Expected " + label);
    await React.act(async () => button.click());
}

test("disconnect aborts pending matches and reconnect matches again for the same album", async (t) => {
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => {
        throw new Error("disabled");
    });
    const late = Promise.withResolvers<unknown[]>();
    batch = () => late.promise;
    const { read, node, settled } = await mount(t, true);
    await until(() => batches.length > 0);
    await press(node, "Disconnect");
    assert.equal(batches[0].signal?.aborted, true);
    late.resolve([first]);
    await settled();
    assert.equal(read().library.tidal, false);
    assert.equal(read().explore.showTidalExplore, false);
    assert.equal(read().a.matchCount, 0);
    batch = async () => [second];
    await press(node, "Connect");
    await until(() => read().a.matchCount === 1);
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 102);
    assert.equal(statuses.length, 3);
});

test("disconnect failure stays visible and preserves the current connection", async (t) => {
    disconnect = async () => ({ success: false });
    const { read, node, settled } = await mount(t, true);
    await settled();
    await press(node, "Disconnect");
    assert.match(node.textContent ?? "", /Failed to disconnect/);
    assert.match(node.textContent ?? "", /Disconnect/);
    assert.equal(read().a.matchCount, 1);
    assert.equal(read().library.tidal, true);
    assert.equal(statuses.length, 1);
});

test("malformed replies cannot assign a provider id to the wrong track", async (t) => {
    currentAlbum = { ...album, tracks: [track, { ...track, id: "other" }] };
    batch = async () => [first];
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 0);
    batch = async () => [{ id: -1 }, { id: "11" }];
    await render(false);
    await render();
    await settled();
    assert.equal(read().a.matchCount, 0);
    assert.equal(batches.length, 2);
});

test("one matching deadline stops the next batch and keeps completed work", async (t) => {
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    currentAlbum = {
        ...album,
        tracks: Array.from({ length: 51 }, (_, i) => ({
            ...track,
            id: String(i),
        })),
    };
    batch = async (input) => {
        now += 15_000;
        return input.map(() => first);
    };
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(batches.length, 1);
    assert.equal(batches[0].tracks.length, 50);
    assert.equal(read().a.matchCount, 50);
    assert.ok(warnings.length);
});

test("ineligible ISRC and duration fields do not invalidate a whole album", async (t) => {
    currentAlbum = {
        ...album,
        tracks: [
            { ...track, isrc: "?" },
            { ...track, id: "x", isrc: " US1234567890 ", duration: Infinity },
        ],
    };
    persisted = async () => {
        throw new Error("private mapping");
    };
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(batches[0].tracks[0].isrc, undefined);
    assert.equal(batches[0].tracks[1].isrc, "US1234567890");
    assert.equal(batches[0].tracks[1].duration, undefined);
    assert.equal(read().a.enrichedTracks?.[1].duration, 255);
    assert.equal(read().a.matchCount, 2);
    assert.equal(JSON.stringify(warnings).includes("private"), false);
});

test("linking as a new listener cannot inherit another account's polling session", async (t) => {
    status = async () => disconnected;
    const late = Promise.withResolvers<{ status: string; username: string }>();
    let polling = false;
    poll = () => {
        polling = true;
        return late.promise;
    };
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => {
        throw new Error("disabled");
    });
    const { read, node, render, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    await until(() => polling);
    account = "listener-b";
    await render();
    await React.act(async () =>
        late.resolve({ status: "success", username: "previous account" }),
    );
    await settled();
    assert.doesNotMatch(
        node.textContent ?? "",
        /previous account|Disconnect|fixture/,
    );
    assert.equal(read().a.matchCount, 0);
    assert.equal(read().library.tidal, false);
});

test("reconnecting retires completed matches even within one clock tick", async (t) => {
    t.mock.method(Date, "now", () => 123456);
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => {
        throw new Error("disabled");
    });
    const { read, node, settled } = await mount(t, true);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 101);
    await press(node, "Disconnect");
    await until(() => read().a.isStatusResolved && !read().a.tidalAvailable);
    assert.equal(read().a.matchCount, 0);
    batch = async () => [second];
    await press(node, "Connect");
    await until(() => read().a.matchCount === 1);
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 102);
    assert.equal(batches.length, 2);
});

test("copy feedback does not leave a timer running after the account changes", async (t) => {
    status = async () => disconnected;
    poll = async () => ({ status: "pending" });
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => undefined);
    const schedule = t.mock.method(globalThis, "setTimeout");
    const cancel = t.mock.method(globalThis, "clearTimeout");
    const { node, render, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    await until(() => !!node.querySelector("code"));
    const timer = schedule.mock.calls.find((c) => c.arguments[1] === 3_000);
    assert.ok(timer);
    account = "listener-b";
    await render();
    assert.ok(cancel.mock.calls.some((c) => c.arguments[0] === timer.result));
});

test("an old clipboard completion cannot launch the device link after switching accounts", async (t) => {
    status = async () => disconnected;
    poll = async () => ({ status: "pending" });
    const opened = t.mock.method(window, "open", () => null);
    const late = Promise.withResolvers<void>();
    t.mock.method(navigator.clipboard, "writeText", () => late.promise);
    const { node, render, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    await until(() => !!node.querySelector("code"));
    account = "listener-b";
    await render();
    await React.act(async () => late.resolve());
    assert.equal(opened.mock.callCount(), 0);
});

for (const changed of [ready, { ...disconnected, available: false }]) {
    test(
        "TIDAL retires a hidden device code when " +
            (changed.available ? "linked elsewhere" : "unavailable"),
        async (t) => {
            status = async () => disconnected;
            let polls = 0;
            poll = async () => {
                polls++;
                return { status: "pending" };
            };
            const opened = t.mock.method(window, "open", () => null);
            const late = Promise.withResolvers<void>();
            t.mock.method(navigator.clipboard, "writeText", () => late.promise);
            const { node, client, settled } = await mount(t, true);
            await settled();
            await press(node, "Connect");
            await until(() => !!node.querySelector("code"));
            await React.act(async () => {
                client.setQueryData(
                    queryKeys.tidalStreamingStatus("listener-a"),
                    changed,
                );
            });
            await until(() => !node.querySelector("code"));
            await React.act(async () => late.resolve());
            assert.equal(opened.mock.callCount(), 0);
            await React.act(async () => {
                await wait(1100);
            });
            assert.equal(polls, 0);
        },
    );
}

test("a consumed device code stops polling on a terminal connection failure", async (t) => {
    status = async () => disconnected;
    let requests = 0;
    poll = async () => {
        requests++;
        return { status: "error", error: "TIDAL connection failed" };
    };
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => undefined);
    const { node, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    await until(() => !!node.querySelector('[role="alert"]'));
    await React.act(async () => {
        await wait(1_100);
    });
    assert.equal(requests, 1);
    assert.match(node.textContent ?? "", /Authentication failed/);
    assert.doesNotMatch(node.textContent ?? "", /Connected as|fixture/);
    assert.equal(statuses.length, 1);
});

test("unknown poll results cannot confirm a connection", async (t) => {
    status = async () => disconnected;
    poll = async () => ({ status: "unknown" });
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => undefined);
    const { node, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    await until(
        () => !!node.querySelector('[role="alert"]') || statuses.length > 1,
    );
    assert.equal(statuses.length, 1);
    assert.match(node.textContent ?? "", /Authentication failed/);
});

test("a delayed disconnect can only submit once", async (t) => {
    const pending = Promise.withResolvers<{ success: boolean }>();
    let submitted = 0;
    disconnect = () => {
        submitted++;
        return pending.promise;
    };
    const { node, settled } = await mount(t, true);
    await settled();
    const button = node.querySelector("button");
    assert.ok(button);
    await React.act(async () => {
        button.click();
        button.click();
    });
    assert.equal(submitted, 1);
    assert.equal(button.disabled, true);
    await React.act(async () => pending.resolve({ success: false }));
    assert.equal(button.disabled, false);
    assert.match(node.textContent ?? "", /Failed to disconnect/);
});

test("a failed status request gives a distinct message from a disabled service", async (t) => {
    status = async () => {
        throw new Error("private");
    };
    const { node, settled } = await mount(t, true);
    await settled();
    assert.match(node.textContent ?? "", /Could not check TIDAL/);
    assert.doesNotMatch(node.textContent ?? "", /administrator|private/);
});

test("disconnect retires personal shelves, mixes and in-flight browse requests", async (t) => {
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => undefined);
    const pending = Promise.withResolvers<{
        shelves: { title: string; contents: never[] }[];
    }>();
    loadHome = () => pending.promise;
    const { client, node, read } = await mount(t, true);
    await until(() => homeSignals.length === 1);
    const mixKey = queryKeys.browseTidalMixes();
    client.setQueryData(mixKey, [{ title: "Old mix" }]);
    client.setQueryData(queryKeys.browseYtMusicMixes(), [{ title: "Keep" }]);
    await press(node, "Disconnect");
    await until(() => !read().library.tidal && read().a.isStatusResolved);
    assert.equal(homeSignals[0]?.aborted, true);
    assert.equal(client.getQueryData(mixKey), undefined);
    assert.deepEqual(client.getQueryData(queryKeys.browseYtMusicMixes()), [
        { title: "Keep" },
    ]);
    loadHome = async () => ({ shelves: [{ title: "New", contents: [] }] });
    await press(node, "Connect");
    await until(() => read().home?.[0]?.title === "New");
    await React.act(async () =>
        pending.resolve({ shelves: [{ title: "Old", contents: [] }] }),
    );
    assert.equal(read().home?.[0]?.title, "New");
    assert.equal(homeSignals.length, 2);
});

async function delayedLink(t: TestContext) {
    status = async () => disconnected;
    const late = Promise.withResolvers<{ status: string }>();
    let polling = false;
    poll = () => {
        polling = true;
        return late.promise;
    };
    t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => undefined);
    const view = await mount(t, true);
    await view.settled();
    await press(view.node, "Connect");
    await until(() => polling);
    await view.render(false);
    return {
        ...view,
        finish: () =>
            React.act(async () => late.resolve({ status: "success" })),
    };
}

test("provider link completion after leaving settings refreshes the initiating listener", async (t) => {
    const { render, read, settled, finish } = await delayedLink(t);
    status = async () => ready;
    await finish();
    await render();
    await settled();
    assert.equal(statuses.length, 2);
    assert.equal(read().library.tidal, true);
    assert.equal(read().a.matchCount, 1);
});

test("an earlier link cannot clear personal shelves after a fresh sign-in", async (t) => {
    const { client, finish, render, settled } = await delayedLink(t);
    sessionVersion++;
    client.clear();
    await render();
    await settled();
    client.setQueryData(queryKeys.browseTidalMixes(), [
        { title: "New session" },
    ]);
    await finish();
    assert.deepEqual(client.getQueryData(queryKeys.browseTidalMixes()), [
        { title: "New session" },
    ]);
    assert.equal(statuses.length, 2);
});

test("unusable verification links do not copy a device code or open a window", async (t) => {
    status = async () => disconnected;
    verification = "http://example.test/device";
    const opened = t.mock.method(window, "open", () => null);
    const clipboard = t.mock.method(
        navigator.clipboard,
        "writeText",
        async () => undefined,
    );
    const { node, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    assert.equal(opened.mock.callCount(), 0);
    assert.equal(clipboard.mock.callCount(), 0);
    assert.match(node.textContent ?? "", /Failed to start TIDAL auth/);
});

test("provider verification addresses without a scheme use HTTPS", async (t) => {
    status = async () => disconnected;
    verification = "link.tidal.com/device";
    const opened = t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", async () => undefined);
    const { node, settled } = await mount(t, true);
    await settled();
    await press(node, "Connect");
    assert.equal(
        opened.mock.calls[0]?.arguments[0],
        "https://link.tidal.com/device",
    );
    assert.equal(opened.mock.calls[0]?.arguments[2], "noopener,noreferrer");
});

test("first valid persisted TIDAL mapping retains provider preference on a mixed row", async (t) => {
    const item = {
        trackId: track.id,
        stale: false,
        trackTidal: { tidalId: 101, duration: 210 },
    };
    persisted = async () => [
        item,
        {
            ...item,
            trackTidal: { tidalId: 102, duration: 217 },
            trackYtMusic: { videoId: "alternate" },
        },
    ];
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 101);
    assert.equal(batches.length, 0);
});

test("a malformed match keeps adjacent hits but retries on the next visit", async (t) => {
    currentAlbum = {
        ...album,
        tracks: [track, { ...track, id: "other" }, { ...track, id: "last" }],
    };
    batch = async () => [first, { id: "bad" }, second];
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 2);
    assert.equal(read().a.enrichedTracks?.[2].tidalTrackId, 102);
    assert.ok(warnings.length > 0);
    batch = async () => [first, first, second];
    await render(false);
    await render();
    await until(() => read().a.matchCount === 3);
    assert.equal(batches.length, 2);
});

test("a negative track duration falls back to the provider", async (t) => {
    currentAlbum = { ...album, tracks: [{ ...track, duration: -9 }] };
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].duration, 255);
});

const invalidDevices = [
    ["user code", { user_code: { bad: true } }],
    ["missing code", { user_code: "  " }],
    ["device code", { device_code: ["unexpected"] }],
    ["overflowing interval", { interval: 2_147_484 }],
    ["fractional interval", { interval: 0.01 }],
    ["overflowing lifetime", { expires_in: 2_147_484 }],
] as const;
for (const [label, overrides] of invalidDevices) {
    test(
        "rejects invalid TIDAL " + label + " before issuing a link",
        async (t) => {
            status = async () => disconnected;
            deviceOverrides = overrides;
            const opened = t.mock.method(window, "open", () => null);
            const write = t.mock.method(
                navigator.clipboard,
                "writeText",
                async () => undefined,
            );
            const { node, settled } = await mount(t, true);
            await settled();
            await press(node, "Connect");
            assert.equal(write.mock.callCount(), 0);
            assert.equal(opened.mock.callCount(), 0);
            assert.match(node.textContent ?? "", /Failed to start TIDAL auth/);
        },
    );
}
