import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { mountProviderView, until } from "../providerViewHarness";
import { queryKeys } from "../../lib/queryKeys";
import { PROVIDER_STATUS_NEGATIVE_TTL_MS } from "../../lib/providerStatus";
import type { DiscoverTrack } from "../../features/discover/types";

GlobalRegistrator.register({ url: "http://localhost/discover" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const enabled = { enabled: true, available: true, authenticated: true };
const publicStatus = { ...enabled, authenticated: false };
const first = { videoId: "yt-first-01", duration: 200 };
const second = { videoId: "yt-second02", duration: 233 };
const tidalHit = { id: 11, duration: 201 };
type Input = {
    title: string;
    artist: string;
    albumTitle?: string;
    duration?: number;
};
type Batch = { inputs: Input[]; signal: AbortSignal };
type Match = (inputs: Input[]) => Promise<unknown[]>;
const tidalCalls: Batch[] = [];
const youtubeCalls: Batch[] = [];
const reads: string[] = [];
const warnings: unknown[][] = [];
let tidal: Match;
let youtube: Match;
let tidalReady: boolean | Promise<boolean>;
let youtubeReady: boolean;
let listener: string | null;
let tracks: DiscoverTrack[] | undefined;

function entry(id: string, available = false): DiscoverTrack {
    return {
        id,
        available,
        artist: "Artist",
        title: "Title " + id,
        album: "Album",
        albumId: "album",
        duration: 200,
        coverUrl: null,
        similarity: 0.8,
        tier: "medium",
        likedAt: null,
        isLiked: false,
    };
}

beforeEach(() => {
    tracks = [entry("a")];
    listener = "one";
    tidalReady = true;
    youtubeReady = true;
    tidal = async (rows) => rows.map(() => tidalHit);
    youtube = async (rows) => rows.map(() => first);
    tidalCalls.length =
        youtubeCalls.length =
        reads.length =
        warnings.length =
            0;
});

const report = (...args: unknown[]) => warnings.push(args);
mock.module("@/lib/logger", {
    exports: {
        frontendLogger: {
            error: report,
            child: () => ({ warn: report, error: report }),
        },
    },
});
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
            getTidalStreamingStatus: async () => {
                reads.push("tidal");
                return { ...enabled, authenticated: await tidalReady };
            },
            getYtMusicStatus: async () => {
                reads.push("youtube");
                return { ...publicStatus, available: youtubeReady };
            },
            matchTidalBatch: async (inputs: Input[], signal: AbortSignal) => {
                tidalCalls.push({ inputs, signal });
                return { matches: await tidal(inputs) };
            },
            matchYtMusicBatch: async (inputs: Input[], signal: AbortSignal) => {
                youtubeCalls.push({ inputs, signal });
                return { matches: await youtube(inputs) };
            },
        },
    },
});

async function mount(t: TestContext, sibling = false) {
    const { useDiscoverProviderGapFill } =
        await import("../../features/discover/hooks/useDiscoverProviderGapFill");
    const { useProviderStatus, useRefreshProviderStatus } =
        await import("../../hooks/useProviderStatus");
    return mountProviderView(t, function usePage() {
        const result = useDiscoverProviderGapFill(tracks);
        useProviderStatus("tidal", { enabled: sibling });
        useProviderStatus("youtube", { enabled: sibling });
        const refresh = useRefreshProviderStatus("tidal");
        return { ...result, refresh, done: !result.isMatching };
    });
}

test("a fully local list needs no status request or match", async (t) => {
    tracks = [entry("local", true)];
    const view = await mount(t);
    await view.settled();
    assert.deepEqual(reads, []);
    assert.equal(view.read().tracks[0].sourceType, "local");
    assert.equal(tidalCalls.length + youtubeCalls.length, 0);
});

test("an expired outage retries only when the Discover gaps change", async (t) => {
    tidalReady = youtubeReady = false;
    const view = await mount(t);
    await view.settled();
    tidalReady = youtubeReady = true;
    tracks = [entry("b")];
    await view.render();
    assert.equal(reads.length, 2);
    await React.act(async () => {
        for (const key of [
            queryKeys.tidalStreamingStatus("one"),
            queryKeys.ytMusicStatus("one"),
        ]) {
            view.client.setQueryData(key, view.client.getQueryData(key), {
                updatedAt: Date.now() - PROVIDER_STATUS_NEGATIVE_TTL_MS - 1,
            });
        }
    });
    tracks = [{ ...entry("b"), isLiked: true }];
    await view.render();
    assert.equal(reads.length, 2);
    tracks = [entry("c")];
    await view.render();
    await until(() => view.read().tracks[0].tidalTrackId === 11);
    assert.equal(reads.length, 4);
    assert.equal(tidalCalls.length, 1);
    assert.equal(youtubeCalls.length, 1);
});

test("unsearchable gaps do not trigger status reads", async (t) => {
    tracks = [
        { ...entry("a"), artist: " " },
        { ...entry("b"), title: "" },
    ];
    const view = await mount(t);
    await view.settled();
    assert.deepEqual(reads, []);
    assert.equal(view.read().providerCounts.local, 2);
});

test("both unavailable providers leave no previous playback hints", async (t) => {
    tidalReady = youtubeReady = false;
    tracks = [
        {
            ...entry("a"),
            sourceType: "tidal",
            streamSource: "tidal",
            tidalTrackId: 33,
        },
    ];
    const view = await mount(t);
    await view.settled();
    assert.equal(view.read().tracks[0].sourceType, "local");
    assert.equal(view.read().tracks[0].streamSource, undefined);
    assert.equal(view.read().tracks[0].tidalTrackId, undefined);
    assert.deepEqual(view.read().providerCounts, {
        local: 1,
        tidal: 0,
        youtube: 0,
    });
    assert.equal(tidalCalls.length + youtubeCalls.length, 0);
});

test("share two status reads, match only gaps and preserve TIDAL priority", async (t) => {
    tracks = [entry("a", true), entry("b"), entry("b")];
    tidal = async () => [tidalHit, null];
    youtube = async () => [first, second];
    const view = await mount(t, true);
    await view.settled();
    const { providerCounts, tracks: rows } = view.read();
    assert.deepEqual(reads.sort(), ["tidal", "youtube"]);
    assert.deepEqual(providerCounts, { local: 1, tidal: 1, youtube: 1 });
    assert.equal(rows[1].tidalTrackId, 11);
    assert.equal(rows[1].youtubeVideoId, undefined);
    assert.equal(rows[2].youtubeVideoId, second.videoId);
    assert.equal(rows[2].duration, 200);
    assert.equal(tidalCalls[0].inputs.length, 2);
    assert.equal(youtubeCalls[0].inputs.length, 2);
    assert.deepEqual(tidalCalls[0].inputs, youtubeCalls[0].inputs);
});

test("a late match is discarded on logout and cannot repopulate the next listener", async (t) => {
    const pending = Promise.withResolvers<unknown[]>();
    tidal = () => pending.promise;
    youtubeReady = false;
    const view = await mount(t);
    await until(() => tidalCalls.length === 1);
    listener = null;
    await view.render();
    assert.equal(tidalCalls[0].signal?.aborted, true);
    assert.equal(view.read().tracks[0].streamSource, undefined);
    listener = "two";
    tidal = async () => [{ id: 77 }];
    await view.render();
    await until(() => view.read().tracks[0].tidalTrackId === 77);
    await React.act(async () => pending.resolve([tidalHit]));
    assert.equal(view.read().tracks[0].tidalTrackId, 77);
    assert.equal(tidalCalls.length, 2);
});

test("disconnect invalidates the same playlist and keeps the public fallback", async (t) => {
    const view = await mount(t);
    await view.settled();
    assert.equal(view.read().tracks[0].tidalTrackId, 11);
    const status = Promise.withResolvers<boolean>();
    tidalReady = status.promise;
    const { searchMatchStore } = await import("../../lib/searchMatchStore");
    searchMatchStore.save([["song", { source: "tidal", tidalTrackId: 11 }]]);
    await React.act(async () => view.read().refresh());
    await until(() => view.read().isMatching);
    assert.equal(searchMatchStore.read("song"), undefined);
    assert.equal(view.read().tracks[0].tidalTrackId, undefined);
    await React.act(async () => status.resolve(false));
    await view.settled();
    assert.equal(view.read().tracks[0].tidalTrackId, undefined);
    assert.equal(view.read().tracks[0].youtubeVideoId, first.videoId);
    assert.equal(youtubeCalls.length, 1);
});

test("same id reuses results for display updates and rechecks changed artist metadata", async (t) => {
    tracks = [entry("a")];
    const view = await mount(t);
    await view.settled();
    tracks = [{ ...entry("a"), isLiked: true, similarity: 0.9 }];
    await view.render();
    await view.settled();
    assert.equal(view.read().tracks[0].isLiked, true);
    assert.equal(tidalCalls.length, 1);
    tidal = async () => [{ id: 55 }];
    tracks = [{ ...entry("a"), artist: "Another artist" }];
    await view.render();
    await until(() => view.read().tracks[0].tidalTrackId === 55);
    assert.equal(tidalCalls[1].inputs[0].artist, "Another artist");
    assert.equal(youtubeCalls.length, 2);
});

test("matching batches respect the provider limit and omit invalid fields", async (t) => {
    tracks = Array.from({ length: 52 }, (_, i) => entry(String(i)));
    tracks[0].duration = Infinity;
    tracks[1].title = "  ";
    tracks[2].artist = " Another ";
    const view = await mount(t);
    await view.settled();
    assert.deepEqual(
        tidalCalls.map((b) => b.inputs.length),
        [50, 1],
    );
    assert.deepEqual(
        youtubeCalls.map((b) => b.inputs.length),
        [50, 1],
    );
    assert.equal(tidalCalls[0].inputs[0].duration, undefined);
    assert.equal(tidalCalls[0].inputs[1].artist, "Another");
    assert.equal(view.read().tracks[1].streamSource, undefined);
    assert.equal(view.read().tracks[51].tidalTrackId, 11);
});

test("a short reply and malformed hits cannot give the wrong recording a match", async (t) => {
    tracks = [entry("a"), entry("b")];
    tidal = async () => [tidalHit];
    youtube = async () => [{ videoId: "bad" }, second];
    const view = await mount(t);
    await view.settled();
    assert.equal(view.read().tracks[0].streamSource, undefined);
    assert.equal(view.read().tracks[1].youtubeVideoId, second.videoId);
    assert.equal(view.read().isMatching, false);
});

test("a provider failure keeps valid fallback matches and omits the raw error", async (t) => {
    tidal = () => {
        throw new Error("private-test-marker");
    };
    const view = await mount(t);
    await view.settled();
    assert.equal(view.read().tracks[0].youtubeVideoId, first.videoId);
    assert.ok(warnings.length > 0);
    assert.ok(
        !warnings
            .flat()
            .some((value) => String(value).includes("private-test-marker")),
    );
});
