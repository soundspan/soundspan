import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
const publicAccess = { ...ready, authenticated: false };
const first = { videoId: "yt-first-01", duration: 222 };
const second = { videoId: "yt-second02", duration: 233 };
const tidalHit = { id: 111, duration: 185 };
const track = { id: "same", title: "First", duration: 0 };
const initial: Album = {
    id: "record",
    title: "Record",
    artist: { id: "performer", name: "Group" },
    tracks: [track, { ...track, title: "Second", id: "other" }],
};
const top: Artist = {
    id: "",
    mbid: "mbid",
    name: "Group",
    topTracks: [
        track,
        { ...track, id: "local", album: { id: "present", title: "Local" } },
    ],
};
type Input = {
    title: string;
    artist: string;
    albumTitle?: string;
    isrc?: string;
    duration?: number;
};
type Batch = { tracks: Input[]; signal: AbortSignal };
type Load = (tracks: Input[]) => Promise<unknown[]>;
let album: Album;
let source: AlbumSource;
let artist: Artist | null;
let user: string | null;
let ytStatus: () => Promise<unknown>;
let tidalStatus: () => Promise<unknown>;
let persisted: () => Promise<unknown[]>;
let yt: Load;
let tidal: Load;
const statuses: AbortSignal[] = [];
const mappings: AbortSignal[] = [];
const batches: Batch[] = [];
const tidalBatches: Batch[] = [];
const warnings: unknown[][] = [];

beforeEach(() => {
    user = "one";
    album = initial;
    artist = null;
    source = "library";
    ytStatus = async () => publicAccess;
    tidalStatus = async () => publicAccess;
    persisted = async () => [];
    yt = async (tracks) =>
        tracks.map((item) => (item.title === "First" ? first : second));
    tidal = async (tracks) => tracks.map(() => null);
    statuses.length =
        mappings.length =
        batches.length =
        tidalBatches.length =
        warnings.length =
            0;
});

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
            user: user ? { id: user } : null,
            isAuthenticated: !!user,
            isLoading: false,
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getTidalStreamingStatus: () => tidalStatus(),
            getYtMusicStatus: (signal: AbortSignal) => {
                statuses.push(signal);
                return ytStatus();
            },
            getAlbumMappings: async (_id: string, signal: AbortSignal) => {
                mappings.push(signal);
                return { mappings: await persisted() };
            },
            matchYtMusicBatch: async (tracks: Input[], signal: AbortSignal) => {
                batches.push({ tracks, signal });
                return { matches: await yt(tracks) };
            },
            matchTidalBatch: async (tracks: Input[], signal: AbortSignal) => {
                tidalBatches.push({ tracks, signal });
                return { matches: await tidal(tracks) };
            },
        },
    },
});

async function until(check: () => boolean) {
    for (let i = 0; i < 400; i++) {
        if (check()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Provider state did not settle");
}

async function hooks() {
    const { useTidalGapFill } =
        await import("../../features/album/hooks/useTidalGapFill");
    const { useYtMusicGapFill } =
        await import("../../features/album/hooks/useYtMusicGapFill");
    const { useTidalTopTracks } =
        await import("../../features/artist/hooks/useTidalTopTracks");
    const { useYtMusicTopTracks } =
        await import("../../features/artist/hooks/useYtMusicTopTracks");
    const { useRemoteProviderConnections } =
        await import("../../hooks/useRemoteProviderConnections");
    return function useViews() {
        const t = useTidalGapFill(album, source);
        const a = useYtMusicGapFill(album, source, t);
        const topTidal = useTidalTopTracks(artist);
        const b = useYtMusicTopTracks(artist, topTidal.enrichedTopTracks);
        const library = useRemoteProviderConnections();
        const done = [t, a, topTidal, b].every(
            (state) => state.isStatusResolved && !state.isMatching,
        );
        return { a, b, library, done };
    };
}

async function mount(t: TestContext) {
    const useViews = await hooks();
    const { createRoot } = await import("react-dom/client");
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const root = createRoot(document.createElement("div"));
    let view!: ReturnType<typeof useViews>;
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

test("a partial TIDAL reply cannot leave YouTube Music matching stuck", async (t) => {
    const primary = Promise.withResolvers<unknown[]>();
    const fallback = Promise.withResolvers<unknown[]>();
    tidalStatus = async () => ready;
    tidal = () => primary.promise;
    yt = async (tracks) => (tracks.length === 2 ? fallback.promise : [second]);
    const { read, settled } = await mount(t);
    await until(() => batches.length === 1 && tidalBatches.length === 1);
    primary.resolve([tidalHit, null]);
    await until(() => read().a.enrichedTracks?.[0].streamSource === "tidal");
    fallback.resolve([first, second]);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 111);
    assert.equal(read().a.enrichedTracks?.[1].youtubeVideoId, second.videoId);
    assert.equal(read().a.matchCount, 1);
    assert.equal(mappings.length, 1);
    assert.equal(batches.length, 1);
});

test("a late TIDAL hit replaces only its YouTube Music fallback", async (t) => {
    const primary = Promise.withResolvers<unknown[]>();
    tidalStatus = async () => ready;
    tidal = () => primary.promise;
    const { read, settled } = await mount(t);
    await until(() => read().a.matchCount === 2);
    primary.resolve([tidalHit, null]);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].streamSource, "tidal");
    assert.equal(read().a.enrichedTracks?.[1].streamSource, "youtube");
    assert.equal(read().a.matchCount, 1);
    assert.equal(mappings.length, 1);
    assert.equal(batches.length, 1);
});

test("album, artist and library share public availability and omit owned tracks", async (t) => {
    artist = top;
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(statuses.length, 1);
    assert.equal(read().library.youtube, true);
    assert.equal(read().a.ytMusicAvailable, true);
    assert.equal(read().b.enrichedTopTracks?.[0].youtubeVideoId, first.videoId);
    assert.equal(read().b.enrichedTopTracks?.[1].streamSource, undefined);
    assert.equal(read().b.matchCount, 1);
    assert.deepEqual(batches.map((call) => call.tracks.length).sort(), [1, 2]);
});

for (const online of [true, false]) {
    test(
        "peer tracks stay on their owning server when " +
            (online ? "online" : "offline"),
        async (t) => {
            const tracks = [
                {
                    ...track,
                    source: "federated" as const,
                    peer: { id: "peer", name: "Peer", online },
                },
                { ...track, id: "two", streamSource: "peer" as const },
            ];
            tidalStatus = async () => ready;
            album = { ...album, tracks };
            artist = { ...top, topTracks: tracks };
            const { read, settled } = await mount(t);
            await settled();
            assert.equal(mappings.length, 0);
            assert.equal(batches.length, 0);
            assert.equal(tidalBatches.length, 0);
            assert.equal(read().a.enrichedTracks, tracks);
            assert.equal(read().b.enrichedTopTracks, tracks);
        },
    );
}

test("a local artist track needs no fallback even without an album title", async (t) => {
    tidalStatus = async () => ready;
    album = { ...album, tracks: [] };
    artist = { ...top, topTracks: [{ ...track, filePath: "local.flac" }] };
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(batches.length, 0);
    assert.equal(tidalBatches.length, 0);
    assert.equal(read().b.enrichedTopTracks, artist.topTracks);
});

test("existing provider identities skip repeat searches for the same recording", async (t) => {
    source = "remote";
    const existing = {
        ...track,
        source: "tidal" as const,
        streamSource: "tidal" as const,
        tidalTrackId: 52,
    };
    album = { ...album, tracks: [existing] };
    tidalStatus = async () => ready;
    tidal = async () => [tidalHit];
    const { read, render, settled } = await mount(t);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 52);
    assert.equal(tidalBatches.length, 0);
    assert.equal(batches.length, 0);
    album = {
        ...album,
        tracks: [
            {
                ...track,
                source: "youtube",
                streamSource: "youtube",
                youtubeVideoId: second.videoId,
            },
        ],
    };
    tidal = async () => [null];
    await render();
    await settled();
    assert.equal(batches.length, 0);
    assert.equal(read().a.enrichedTracks?.[0].youtubeVideoId, second.videoId);
});

test("a nonplayable YouTube id is skipped in mappings and rejected in batches", async (t) => {
    persisted = async () => [
        { trackId: track.id, stale: false, trackYtMusic: { videoId: "short" } },
    ];
    yt = async (tracks) =>
        tracks.map(() => ({ ...first, videoId: "toolongfortheplayer" }));
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(batches[0].tracks.length, 2);
    assert.equal(read().a.matchCount, 0);
    assert.equal(read().a.enrichedTracks, initial.tracks);
});

test("a TIDAL marker without a playable ID leaves the position available for fallback", async (t) => {
    album = {
        ...album,
        tracks: [
            { ...track, streamSource: "tidal", tidalTrackId: 0 },
            { ...track, id: "other", streamSource: "tidal" },
        ],
    };
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(batches.length, 1);
    assert.equal(read().a.matchCount, 2);
    for (const item of read().a.enrichedTracks ?? []) {
        assert.equal(item.streamSource, "youtube");
        assert.equal(item.tidalTrackId, undefined);
        assert.equal(item.youtubeVideoId, first.videoId);
    }
});

test("a failed search cannot leave invalid provider markers playable", async (t) => {
    const invalid = [
        { ...track, streamSource: "youtube" as const, youtubeVideoId: "short" },
        { ...track, streamSource: "tidal" as const, tidalTrackId: -2 },
    ];
    album = { ...album, tracks: invalid };
    artist = { ...top, topTracks: invalid };
    yt = async (entries) => entries.map(() => null);
    const { read, settled } = await mount(t);
    await settled();
    for (const items of [read().a.enrichedTracks, read().b.enrichedTopTracks]) {
        assert.equal(items?.[0].streamSource, undefined);
        assert.equal(items?.[0].youtubeVideoId, undefined);
        assert.equal(items?.[1].streamSource, undefined);
        assert.equal(items?.[1].tidalTrackId, undefined);
    }
    assert.equal(invalid[0].streamSource, "youtube");
});

test("unsearchable positions cannot reject good neighbors or lose a stored match", async (t) => {
    album = {
        ...album,
        artist: undefined,
        tracks: [
            { ...track, title: "", id: "mapped" },
            { ...track, title: "", id: "empty", artist: { name: "One" } },
            { ...track, artist: { name: "One" } },
            { ...track, id: "noartist" },
            {
                ...track,
                id: "second",
                title: "Second",
                artist: { name: "Two" },
            },
        ],
    };
    persisted = async () => [
        { trackId: "mapped", stale: false, trackYtMusic: first },
    ];
    const { read, settled } = await mount(t);
    await settled();
    assert.deepEqual(
        batches[0].tracks.map((item) => item.title),
        ["First", "Second"],
    );
    assert.deepEqual(
        read().a.enrichedTracks?.map((item) => item.youtubeVideoId),
        [first.videoId, undefined, first.videoId, undefined, second.videoId],
    );
});

test("confirmed TIDAL mappings avoid redundant YouTube searches only while linked", async (t) => {
    tidalStatus = async () => ready;
    persisted = async () => [
        {
            trackId: track.id,
            stale: false,
            trackTidal: { tidalId: 543, duration: 230 },
        },
    ];
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].tidalTrackId, 543);
    assert.deepEqual(
        batches[0].tracks.map((item) => item.title),
        ["Second"],
    );
    assert.equal(mappings.length, 1);
    await render(false);
    user = "two";
    tidalStatus = async () => publicAccess;
    await render();
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].youtubeVideoId, first.videoId);
    assert.equal(batches[1].tracks.length, 2);
});

test("logout cancels a batch and a replacement listener gets fresh results", async (t) => {
    const late = Promise.withResolvers<unknown[]>();
    yt = () => late.promise;
    const { read, render, settled, client } = await mount(t);
    await until(() => batches.length > 0);
    user = null;
    client.clear();
    await render();
    assert.equal(batches[0].signal?.aborted, true);
    assert.equal(read().a.matchCount, 0);
    late.resolve([first, second]);
    user = "two";
    yt = async () => [null, second];
    await render();
    await settled();
    assert.equal(read().a.matchCount, 1);
    assert.equal(read().a.enrichedTracks?.[0].streamSource, undefined);
    assert.equal(statuses.length, 2);
});

test("a late status cannot publish the previous listener's connection", async (t) => {
    const late = Promise.withResolvers<typeof ready>();
    ytStatus = () => late.promise;
    const { render, read, settled } = await mount(t);
    user = "two";
    ytStatus = async () => ({ ...ready, enabled: false });
    await render();
    late.resolve(ready);
    await settled();
    assert.equal(statuses[0]?.aborted, true);
    assert.equal(read().a.ytMusicAvailable, false);
    assert.equal(read().library.youtube, false);
    assert.equal(batches.length, 0);
});

test("101 unmatched positions use 50, 50 and 1 despite duplicate ids", async (t) => {
    album = {
        ...album,
        tracks: Array.from({ length: 101 }, (_, i) => ({
            ...track,
            title: String(i),
            isrc: "bad",
        })),
    };
    yt = async (entries) =>
        entries.map((item) => ({
            ...first,
            videoId: "yt-" + item.title.padStart(8, "0"),
        }));
    const { read, settled } = await mount(t);
    await settled();
    assert.deepEqual(
        batches.map((page) => page.tracks.length),
        [50, 50, 1],
    );
    assert.equal(batches[0].tracks[0].isrc, undefined);
    assert.equal(read().a.matchCount, 101);
    assert.equal(
        read().a.enrichedTracks?.at(-1)?.youtubeVideoId,
        "yt-00000100",
    );
});

test("the first valid mapping wins per provider, skipping stale, invalid and local rows", async (t) => {
    const row = { trackId: "same", stale: false };
    album = {
        ...album,
        tracks: [
            ...initial.tracks!,
            { ...track, id: "local", filePath: "local.flac" },
        ],
    };
    persisted = async () => [
        { ...row, trackTidal: { tidalId: 1 } },
        { ...row, stale: true, trackYtMusic: second },
        { ...row, trackYtMusic: { ...first, videoId: "../invalid" } },
        { ...row, trackYtMusic: first },
        { ...row, trackYtMusic: second },
        { ...row, trackId: "local", trackYtMusic: first },
    ];
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(read().a.enrichedTracks?.[0].youtubeVideoId, first.videoId);
    assert.equal(read().a.enrichedTracks?.[0].duration, 222);
    assert.equal(read().a.enrichedTracks?.[2].youtubeVideoId, undefined);
    assert.equal(read().a.matchCount, 2);
    assert.deepEqual(
        batches[0].tracks.map((item) => item.title),
        ["Second"],
    );
});

test("a failed batch is retryable and never logs provider details", async (t) => {
    yt = async () => {
        throw new Error("private-marker");
    };
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 0);
    assert.ok(warnings.length > 0);
    assert.equal(JSON.stringify(warnings).includes("private-marker"), false);
    yt = async () => [first, second];
    await render(false);
    await render();
    await until(() => read().a.matchCount === 2);
});

test("a malformed result cannot shift a hit to another position", async (t) => {
    yt = async () => [second];
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 0);
    await render(false);
    yt = async () => [{ ...first, videoId: "bad/name" }, second];
    await render();
    await settled();
    assert.equal(read().a.matchCount, 1);
    assert.equal(read().a.enrichedTracks?.[1].youtubeVideoId, second.videoId);
});

test("replacing metadata in the same album retires pending requests", async (t) => {
    const late = Promise.withResolvers<unknown[]>();
    yt = () => late.promise;
    const { render, settled, read } = await mount(t);
    await until(() => batches.length > 0);
    album = { ...album, tracks: [{ ...track, title: "Replacement" }] };
    yt = async () => [second];
    await render();
    late.resolve([first, null]);
    await settled();
    assert.equal(batches[0].signal?.aborted, true);
    assert.equal(read().a.enrichedTracks?.[0].youtubeVideoId, second.videoId);
});

test("discovery and unknown albums keep TIDAL and submit only the eligible fallback", async (t) => {
    source = "discovery";
    const primary = {
        ...track,
        streamSource: "tidal" as const,
        tidalTrackId: 321,
        duration: 201,
    };
    const gap = {
        ...track,
        id: "new",
        title: "Second",
        filePath: "preview.flac",
    };
    album = { ...album, tracks: [primary, gap] };
    artist = {
        ...top,
        topTracks: [
            primary,
            {
                ...gap,
                filePath: undefined,
                album: { id: "", title: "Unknown Album" },
            },
            top.topTracks![1],
        ],
    };
    const { read, settled } = await mount(t);
    await settled();
    assert.equal(batches.length, 2);
    for (const batch of batches)
        assert.deepEqual(
            batch.tracks.map((item) => item.title),
            ["Second"],
        );
    for (const tracks of [
        read().a.enrichedTracks,
        read().b.enrichedTopTracks,
    ]) {
        assert.equal(tracks?.[0].tidalTrackId, 321);
        assert.equal(tracks?.[1].youtubeVideoId, second.videoId);
        assert.equal(tracks?.[1].duration, 233);
    }
    assert.equal(read().b.enrichedTopTracks?.[2].streamSource, undefined);
});

test("a full primary result cancels pending fallback work", async (t) => {
    const primary = Promise.withResolvers<unknown[]>();
    const fallback = Promise.withResolvers<unknown[]>();
    tidalStatus = async () => ready;
    tidal = () => primary.promise;
    yt = () => fallback.promise;
    const { read, settled } = await mount(t);
    await until(() => batches.length === 1 && tidalBatches.length === 1);
    primary.resolve([tidalHit, tidalHit]);
    await settled();
    assert.equal(read().a.matchCount, 0);
    assert.equal(batches[0].signal?.aborted, true);
    assert.equal(read().a.enrichedTracks?.[1].tidalTrackId, 111);
    fallback.resolve([first, second]);
});

test("a failed mapping read falls through for both services, then retries on revisit", async (t) => {
    persisted = async () => {
        throw new Error("private-marker");
    };
    tidalStatus = async () => ready;
    const { read, settled, render } = await mount(t);
    await settled();
    assert.equal(read().a.matchCount, 2);
    assert.equal(mappings.length, 1);
    assert.equal(JSON.stringify(warnings).includes("private-marker"), false);
    persisted = async () => [
        {
            trackId: "same",
            stale: false,
            trackTidal: { tidalId: 345, duration: 222 },
        },
    ];
    await render(false);
    await render();
    await until(() => read().a.enrichedTracks?.[0].tidalTrackId === 345);
    assert.equal(mappings.length, 2);
});
