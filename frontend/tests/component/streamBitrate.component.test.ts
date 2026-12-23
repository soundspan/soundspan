import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "../../lib/queryKeys";
import { PROVIDER_STATUS_NEGATIVE_TTL_MS } from "../../lib/providerStatus";

GlobalRegistrator.register({ url: "http://localhost/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

type Source = "youtube" | "tidal" | "peer" | "youtube-direct";
type Row = {
    id: string;
    streamSource?: Source;
    source?: string;
    filePath?: string;
    peer?: { name: string };
    tidalTrackId?: number;
    youtubeVideoId?: string;
};
type Call = {
    kind: string;
    id: string | number;
    listener: string;
    signal?: AbortSignal;
};
const calls: Call[] = [];
const loads = (kind: string) => calls.filter((call) => call.kind === kind);
const yt = (id: string): Row => ({
    id,
    streamSource: "youtube",
    youtubeVideoId: id,
});
const tidal = (id: number): Row => ({
    id: "td:" + id,
    streamSource: "tidal",
    tidalTrackId: id,
});
let listener: string;
let current: Row | null;
let playbackType: string;
let local: boolean;
/** Another track than the selected one, or null before any load. */
let loadedFor: string | null | undefined;
let copy: { codec: string; bitrateKbps: number } | undefined;
let loaded: { videoId: string; usePublic: boolean } | undefined;
let linked: boolean;
let isOffline: boolean;
let enabled: boolean;
let load: (call: Call) => Promise<string>;

beforeEach(() => {
    calls.length = 0;
    listener = "one";
    current = null;
    playbackType = "track";
    local = false;
    copy = undefined;
    loadedFor = undefined;
    loaded = undefined;
    linked = true;
    isOffline = false;
    enabled = true;
    load = async (call) => call.listener;
});

const status = (kind: string) => async (signal: AbortSignal) => {
    calls.push({ kind, id: kind, listener, signal });
    return { enabled, available: true, authenticated: linked };
};

async function lookup(kind: string, id: string | number, signal?: AbortSignal) {
    const call = { kind, id, listener, signal };
    calls.push(call);
    return load(call);
}

mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            user: listener ? { id: listener } : null,
            isAuthenticated: !!listener && !isOffline,
            isLoading: false,
        }),
    },
});
mock.module("@/lib/audio-context", {
    exports: {
        useAudioState: () => ({ currentTrack: current, playbackType }),
        usePlaybackStatus: () => ({ streamProfile: readProfile() }),
    },
});
/** What the player published for the source that it loaded. */
function readProfile() {
    const trackId = loadedFor ?? current?.id;
    if (!trackId || loadedFor === null) return null;
    const base = { mode: "direct", trackId };
    if (copy) return { ...base, sourceType: "device", ...copy };
    if (local) return { ...base, sourceType: "local" };
    if (loaded) return { ...base, sourceType: "ytmusic", youtube: loaded };
    return { ...base, sourceType: "unknown" };
}
mock.module("@/lib/api", {
    exports: {
        api: {
            getTidalStreamingStatus: status("tidal-status"),
            getYtMusicStatus: status("youtube-status"),
            getYtMusicStreamInfo: async (
                id: string,
                _quality?: string,
                options?: { signal?: AbortSignal; usePublic?: boolean },
            ) => ({
                acodec: await lookup(
                    options?.usePublic === false ? "linked" : "public",
                    id,
                    options?.signal,
                ),
                abr: 128,
            }),
            getTidalStreamInfo: async (
                id: number,
                _quality?: string,
                signal?: AbortSignal,
            ) => ({
                acodec: await lookup("tidal", id, signal),
                quality: "HIGH",
                bit_depth: null,
                sample_rate: null,
            }),
            getLocalTrackAudioInfo: async (
                id: string,
                options: { playback?: boolean; signal?: AbortSignal },
            ) => ({
                codec: await lookup(
                    options.playback ? "playback" : "source",
                    id,
                    options.signal,
                ),
                lossless: false,
                bitrate: 192,
                bitDepth: null,
                sampleRate: null,
            }),
        },
    },
});
async function until(done: () => boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (done()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Quality request did not settle");
}

async function mount(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { useStreamBitrate } = await import("../../hooks/useStreamBitrate");
    const { useRefreshProviderStatus } =
        await import("../../hooks/useProviderStatus");
    const root = createRoot(document.createElement("div"));
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const values: Array<ReturnType<typeof useStreamBitrate>> = [];
    let refresh!: () => void;
    function Player({ index }: { index: number }) {
        values[index] = useStreamBitrate();
        refresh = useRefreshProviderStatus(
            current?.streamSource === "tidal" ? "tidal" : "youtube",
        );
        return null;
    }
    const render = (count = 2) =>
        React.act(async () => {
            const players = Array.from({ length: count }, (_, index) =>
                React.createElement(Player, { key: index, index }),
            );
            root.render(
                React.createElement(
                    QueryClientProvider,
                    { client },
                    ...players,
                ),
            );
        });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
    });
    await render();
    return {
        client,
        render,
        read: (index = 0) => values[index],
        refresh: () => React.act(async () => refresh()),
    };
}

test("one request per local representation and listener across both players", async (t) => {
    current = { id: "local" };
    local = true;
    load = async (call) => call.kind + call.listener;
    const { read, render } = await mount(t);
    await until(
        () => read(1)?.qualityBadge?.label === "PLAYBACKONE · 192 kbps",
    );
    assert.equal(read().localQuality?.codec, "sourceone");
    assert.deepEqual(
        calls.map((c) => c.kind),
        ["source", "playback"],
    );
    listener = "two";
    await render();
    assert.notEqual(read().localQuality?.codec, "sourceone");
    await until(
        () => read(1)?.qualityBadge?.label === "PLAYBACKTWO · 192 kbps",
    );
    assert.equal(calls.length, 4);
    listener = "";
    await render();
    assert.equal(read().qualityBadge, null);
    assert.equal(calls.length, 4);
});

test("one observer can leave without cancelling a peer lookup, the last one stops it", async (t) => {
    current = { id: "other", streamSource: "peer" };
    local = true;
    const gate = Promise.withResolvers<string>();
    load = () => gate.promise;
    const { render } = await mount(t);
    await until(() => loads("source").length > 0);
    assert.equal(calls.length, 1);
    const [request] = calls;
    await render(1);
    assert.equal(request.signal?.aborted, false);
    await render(0);
    assert.equal(request.signal?.aborted, true);
    gate.resolve("late");
});

test("a new video hides the previous badge until its own reply arrives", async (t) => {
    current = yt("video-12345");
    linked = false;
    const { read, render } = await mount(t);
    await until(() => read().codec === "one");
    const gate = Promise.withResolvers<string>();
    load = () => gate.promise;
    current = yt("video-12346");
    await render();
    assert.equal(read().codec, null);
    assert.equal(read(1).qualityBadge?.label, "Unknown");
    await React.act(async () => gate.resolve("opus"));
    await until(() => read().codec === "opus");
    assert.equal(loads("public").length, 2);
    assert.equal(loads("youtube-status").length, 1);
});

test("late sign-in keeps a public load on public metadata until the track changes", async (t) => {
    current = yt("video-12345");
    loaded = { videoId: "video-12345", usePublic: true };
    linked = true;
    load = async (call) => call.kind;
    const { read, render } = await mount(t);
    await until(() => !!read(1).codec);
    assert.equal(read().codec, "public");
    assert.equal(loads("public").length, 1);
    assert.equal(loads("linked").length, 0);
    current = yt("video-12346");
    await render();
    await until(() => read().codec === "linked");
    assert.equal(loads("linked").length, 1);
    assert.equal(loads("linked")[0].id, "video-12346");
});

test("a linked load loses its reading on disconnect without querying a different rendition", async (t) => {
    current = yt("video-12347");
    loaded = { videoId: "video-12347", usePublic: false };
    load = async (call) => call.kind;
    const { client, read, refresh } = await mount(t);
    await until(() => read(1).codec === "linked");
    linked = false;
    await refresh();
    await until(
        () =>
            client.getQueryState(queryKeys.ytMusicStatus(listener))?.status ===
            "success",
    );
    await React.act(async () => {
        await wait(10);
    });
    assert.equal(loads("public").length, 0);
    assert.equal(read().qualityBadge?.label, "Unknown");
    assert.equal(read(1).codec, null);
});

test("YouTube Music connections retire linked quality and switch to public reads", async (t) => {
    current = yt("video-12347");
    const gate = Promise.withResolvers<string>();
    load = (call) =>
        call.kind === "linked" ? gate.promise : Promise.resolve("public");
    const { read, refresh } = await mount(t);
    await until(() => loads("linked").length > 0);
    assert.equal(loads("linked").length, 1);
    linked = false;
    await refresh();
    await until(() => read().codec === "public");
    assert.equal(loads("linked")[0].signal?.aborted, true);
    assert.equal(loads("public").length, 1);
    await React.act(async () => gate.resolve("late"));
    assert.equal(read(1).codec, "public");
});

test("a TIDAL connection cannot inherit another connection's quality", async (t) => {
    current = tidal(37);
    const { read, refresh } = await mount(t);
    await until(() => read().tidalQuality?.codec === "one");
    assert.equal(loads("tidal").length, 1);
    linked = false;
    await refresh();
    await until(() => !read().tidalQuality);
    assert.equal(read().qualityBadge?.label, "Unknown");
    assert.equal(loads("tidal").length, 1);
    linked = true;
    load = async () => "two";
    await refresh();
    await until(() => read().tidalQuality?.codec === "two");
    assert.equal(loads("tidal").length, 2);
});

test("disabled, synthetic and non-track sources do no quality work", async (t) => {
    enabled = false;
    current = tidal(38);
    const { read, render } = await mount(t);
    current = yt("video-12348");
    await render();
    current = { id: "lastfm-123" };
    await render();
    current = { id: "yt", streamSource: "youtube-direct" };
    await render();
    current = { id: "track" };
    playbackType = "audiobook";
    await render();
    assert.equal(read().qualityBadge, null);
    assert.equal(calls.filter((c) => !c.kind.endsWith("-status")).length, 0);
});

test("an expired negative check is retried only on a different track", async (t) => {
    current = yt("video-00101");
    enabled = false;
    const { client, render, read } = await mount(t);
    const key = queryKeys.ytMusicStatus(listener);
    await until(() => client.getQueryState(key)?.status === "success");
    assert.equal(loads("youtube-status").length, 1);
    current = yt("video-00102");
    await render();
    assert.equal(loads("youtube-status").length, 1);
    enabled = true;
    await React.act(async () => {
        client.setQueryData(key, client.getQueryData(key), {
            updatedAt: Date.now() - PROVIDER_STATUS_NEGATIVE_TTL_MS - 1,
        });
        await wait(10);
    });
    await render();
    assert.equal(loads("youtube-status").length, 1);
    current = yt("video-00103");
    await render();
    await until(() => read().codec === "one");
    assert.equal(loads("youtube-status").length, 2);
    assert.equal(loads("linked").length, 1);
    assert.equal(loads("linked")[0].id, "video-00103");
});

test("a failed read clears the badge and retries on a future visit", async (t) => {
    current = { id: "recoverable" };
    local = true;
    load = async () => {
        throw new Error("offline");
    };
    const { render, read } = await mount(t);
    await until(() => loads("source").length > 0);
    assert.equal(read().qualityBadge, null);
    await render(0);
    assert.equal(loads("source").length, 1);
    load = async () => "flac";
    await render();
    await until(() => read().localQuality?.codec === "flac");
    assert.equal(loads("source").length, 2);
});

test("an unknown codec with a built-in property name remains display text", async () => {
    const { formatYtQualityBadge } =
        await import("../../hooks/useStreamBitrate");
    assert.equal(formatYtQualityBadge("constructor", null), "CONSTRUCTOR");
    assert.equal(
        formatYtQualityBadge("__proto__", 320),
        "__PROTO__ · 320 kbps",
    );
});
mock.module("@/lib/audio-state-context", {
    exports: { useAudioState: () => ({ currentTrack: current }) },
});
mock.module("@/lib/audio-playback-context", {
    exports: { usePlaybackStatus: () => ({ streamProfile: null }) },
});

async function renderInfo(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { PlaybackQualityBadgeWithStats } =
        await import("../../components/player/PlaybackQualityBadgeWithStats");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const render = () =>
        React.act(async () => {
            root.render(
                React.createElement(
                    QueryClientProvider,
                    { client },
                    React.createElement(PlaybackQualityBadgeWithStats, {
                        size: "mini",
                    }),
                ),
            );
        });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
        host.remove();
    });
    await render();
    await until(() => Boolean(host.querySelector("button[aria-expanded]")));
    await React.act(async () =>
        host.querySelector<HTMLButtonElement>("button")?.click(),
    );
    return {
        render,
        details: () => host.querySelector("section")?.textContent ?? "",
    };
}

test("stream info shows one TIDAL estimate and clears its contents at logout", async (t) => {
    current = tidal(37);
    load = async () => "aac";
    const { render, details } = await renderInfo(t);
    await until(() => details().includes("320 kbps"));
    assert.match(details(), /ServiceTIDALCodecAACQualityHIGH/);
    assert.match(details(), /LosslessNo/);
    assert.equal(loads("tidal").length, 1);
    listener = "";
    await render();
    assert.equal(details(), "");
});

test("a lossless TIDAL reading omits the lossy estimate", async (t) => {
    current = tidal(37);
    load = async () => "flac";
    const { details } = await renderInfo(t);
    await until(() => details().includes("LosslessYes"));
    assert.doesNotMatch(details(), /Bitrate|kbps/);
});

test("stream info displays the measured YouTube Music bitrate without local fields", async (t) => {
    current = yt("video-12345");
    load = async () => "opus";
    const { details } = await renderInfo(t);
    await until(() => details().includes("128 kbps"));
    assert.match(details(), /ServiceYouTube MusicCodecOPUS/);
    assert.doesNotMatch(details(), /File|Delivery|Lossless|Quality/);
    assert.equal(loads("linked").length, 1);
});

test("peer stream info identifies the peer and omits directory names", async (t) => {
    current = {
        id: "shared",
        streamSource: "peer",
        source: "federated",
        peer: { name: "Other library" },
        filePath: "private\\path/to/song.mp3",
    };
    load = async () => "mp3";
    const { details } = await renderInfo(t);
    await until(() => details().includes("192 kbps"));
    assert.match(details(), /ServiceOther libraryFilesong.mp3/);
    assert.doesNotMatch(details(), /private|path|Delivery/);
});

test("a saved copy shows its own quality and asks the server nothing", async (t) => {
    current = { id: "saved" };
    // The previous track streamed, and this one has no source yet.
    local = true;
    loadedFor = "streamed";
    const view = await mount(t);
    assert.equal(view.read().qualityBadge, null);
    local = false;
    loadedFor = undefined;
    copy = { codec: "MP3", bitrateKbps: 128 };
    await view.render();
    assert.equal(view.read().qualityBadge?.label, "MP3 · 128 kbps");
    copy = { codec: "FLAC", bitrateKbps: 900 };
    await view.render();
    assert.equal(view.read().qualityBadge?.label, "FLAC");
    assert.deepEqual(calls, []);
});

test("a cold offline launch shows the badge of the saved copy", async (t) => {
    current = { id: "saved" };
    copy = { codec: "MP3", bitrateKbps: 128 };
    isOffline = true;
    const view = await mount(t);
    assert.equal(view.read().qualityBadge?.label, "MP3 · 128 kbps");
    listener = "";
    await view.render();
    assert.equal(view.read().qualityBadge, null);
    assert.deepEqual(calls, []);
});

for (const [codec, row] of [
    ["M4A", null],
    ["OGG", null],
    ["MP3", "LosslessNo"],
    ["FLAC", "LosslessYes"],
] as const) {
    test(`stream info says of a saved ${codec} file: ${row}`, async (t) => {
        current = { id: "saved", filePath: "music/song.flac" };
        copy = { codec, bitrateKbps: 900 };
        const { details } = await renderInfo(t);
        assert.match(details(), /DeliveryOn this device/);
        assert.doesNotMatch(details(), /song\.flac/);
        if (row) assert.match(details(), new RegExp(row));
        else assert.doesNotMatch(details(), /Lossless/);
    });
}
