import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
after(() => GlobalRegistrator.unregister());

type Row = Record<string, unknown>;
interface QueuedTrack {
    id: string;
    streamSource?: string;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    loudnessLufs?: number | null;
}

let loadPlaylist: () => Promise<{ items: Row[] }>;
const played: { tracks: QueuedTrack[]; index: number }[] = [];
const errors: string[] = [];

mock.module("@/hooks/useQueries", {
    exports: {
        usePlaylistsQuery: () => ({
            data: [{ id: "pl-1", name: "Mixed", trackCount: 4, items: [] }],
            isLoading: false,
        }),
        useLikedPlaylistQuery: () => ({ data: { total: 0 } }),
        queryKeys: { playlists: () => ["playlists"] },
    },
});
mock.module("@tanstack/react-query", {
    exports: {
        useQueryClient: () => ({ invalidateQueries: () => undefined }),
    },
});
mock.module("next/navigation", { exports: { useRouter: () => ({}) } });
mock.module("next/link", {
    defaultExport: ({ children }: { children: React.ReactNode }) =>
        React.createElement("div", null, children),
});
mock.module("@/lib/auth-context", { exports: { useAuth: () => ({}) } });
mock.module("@/lib/features-context", {
    exports: { useFeatures: () => ({ federation: false }) },
});
mock.module("@/features/social/hooks/usePeerPlaylists", {
    exports: { usePeerPlaylists: () => ({ playlists: [] }) },
});
mock.module("@/lib/audio-context", {
    exports: {
        useAudioControls: () => ({
            playTracks: (tracks: QueuedTrack[], index: number) =>
                played.push({ tracks, index }),
        }),
    },
});
mock.module("@/lib/toast-context", {
    exports: {
        useToast: () => ({
            toast: { error: (message: string) => errors.push(message) },
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getPlaylist: () => loadPlaylist(),
            getCoverArtUrl: (url: string) => url,
        },
    },
});
mock.module("@/lib/logger", {
    exports: { frontendLogger: { error: () => undefined } },
});

function row(id: string, track: Row, isPlayable = true): Row {
    return {
        id: `item-${id}`,
        type: "track",
        sort: 0,
        playback: { isPlayable, reason: null, message: null },
        track: {
            id,
            title: id,
            duration: 100,
            album: {
                id: "album",
                title: "Album",
                artist: { id: "artist", name: "Artist" },
            },
            ...track,
        },
    };
}

beforeEach(() => {
    played.length = 0;
    errors.length = 0;
});

async function pressPlay(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { default: PlaylistsPage } = await import("../../app/playlists/page");
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    t.after(async () => {
        await React.act(async () => root.unmount());
        element.remove();
    });
    await React.act(async () =>
        root.render(React.createElement(PlaylistsPage)),
    );
    const button = element.querySelector<HTMLButtonElement>(
        'button[title="Play playlist"]',
    );
    assert.ok(button);
    await React.act(async () => button.click());
}

test("Play queues each song with the source that can stream it", async (t) => {
    loadPlaylist = async () => ({
        items: [
            row("local-1", { source: "local", loudnessLufs: -7 }),
            row("tidal:42", { streamSource: "tidal", tidalTrackId: 42 }),
            row("gone", { source: "local" }, false),
            row("yt:abc", { streamSource: "youtube", youtubeVideoId: "abc" }),
        ],
    });
    await pressPlay(t);

    assert.equal(played.length, 1);
    assert.equal(played[0].index, 0);
    const [local, tidal, youtube] = played[0].tracks;
    assert.deepEqual(
        played[0].tracks.map(({ id }) => id),
        ["local-1", "tidal:42", "yt:abc"],
    );
    assert.equal(local.loudnessLufs, -7);
    assert.equal(tidal.streamSource, "tidal");
    assert.equal(tidal.tidalTrackId, 42);
    assert.equal(youtube.streamSource, "youtube");
    assert.equal(youtube.youtubeVideoId, "abc");
    assert.deepEqual(errors, []);
});

test("Play says so when no song of the playlist can be played", async (t) => {
    loadPlaylist = async () => ({
        items: [row("gone", { source: "local" }, false)],
    });
    await pressPlay(t);

    assert.equal(played.length, 0);
    assert.deepEqual(errors, ["No playable tracks in this playlist yet"]);
});

test("Play says so when the playlist cannot be loaded", async (t) => {
    loadPlaylist = async () => {
        throw new Error("offline");
    };
    await pressPlay(t);

    assert.equal(played.length, 0);
    assert.deepEqual(errors, ["Failed to play playlist"]);
});
