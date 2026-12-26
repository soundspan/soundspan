import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    installTrackOverflowHarness,
    trackOverflowIcon,
} from "../trackOverflowHarness";

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const state = {
    played: [] as Array<{ tracks: unknown[]; index: number }>,
    routed: [] as string[],
    tidalAvailable: true,
    tidalStatusFails: false,
    youtubeAvailable: false,
    tidalAnswer: Promise.resolve() as Promise<void>,
    youtubeTitles: [] as string[],
    downloadsEnabled: false,
    youtubeAnswer: Promise.resolve() as Promise<void>,
    serviceOrder: ["tidal", "ytmusic"],
    matchRequests: [] as string[],
    statusRequests: [] as string[],
    userId: "listener",
    playedNext: [] as unknown[],
    tidalMatches: [] as Array<{
        id: number;
        title: string;
        version?: string;
        artist: string;
        album?: string;
        duration: number;
    } | null>,
};

mock.module("lucide-react", {
    namedExports: {
        ChevronRight: trackOverflowIcon,
        Download: trackOverflowIcon,
        Send: trackOverflowIcon,
        Play: trackOverflowIcon,
        Pause: trackOverflowIcon,
        Music: trackOverflowIcon,
        EllipsisVertical: trackOverflowIcon,
        Link: trackOverflowIcon,
        ListEnd: trackOverflowIcon,
        ListPlus: trackOverflowIcon,
        Map: trackOverflowIcon,
        Plus: trackOverflowIcon,
        Share2: trackOverflowIcon,
        User: trackOverflowIcon,
        Disc3: trackOverflowIcon,
        AudioWaveform: trackOverflowIcon,
        Radio: trackOverflowIcon,
        ThumbsDown: trackOverflowIcon,
    },
});

installTrackOverflowHarness(mock, {
    useAudioControls: () => ({
        playNext: (track: unknown) => state.playedNext.push(track),
        addToQueue: () => undefined,
        playTrack: () => undefined,
        playTracks: (tracks: unknown[], index: number) => {
            state.played.push({ tracks, index });
        },
        startVibeMode: async () => ({ success: true, trackCount: 10 }),
    }),
    useAudioState: () => ({
        playbackType: "track",
        currentTrack: null,
    }),
});

mock.module("@/lib/audio-playback-context", {
    namedExports: {
        usePlaybackStatus: () => ({ isPlaying: false }),
    },
});

mock.module("@/lib/api", {
    namedExports: {
        hasApiErrorStatus: () => false,
        api: {
            getCoverArtUrl: (url: string) => url,
            addTrackToPlaylist: async () => undefined,
            getTidalStreamingStatus: async () => {
                state.statusRequests.push("tidal");
                if (state.tidalStatusFails) throw new Error("status failed");
                return {
                    enabled: state.tidalAvailable,
                    available: state.tidalAvailable,
                    authenticated: state.tidalAvailable,
                    credentialsConfigured: state.tidalAvailable,
                };
            },
            getYtMusicStatus: async () => {
                state.statusRequests.push("ytmusic");
                return {
                    enabled: state.youtubeAvailable,
                    available: state.youtubeAvailable,
                    authenticated: false,
                    credentialsConfigured: false,
                };
            },
            matchTidalBatch: async () => {
                state.matchRequests.push("tidal");
                await state.tidalAnswer;
                return { matches: state.tidalMatches };
            },
            matchYtMusicBatch: async (
                tracks: { title: string; artist: string }[],
            ) => {
                state.matchRequests.push("ytmusic");
                state.youtubeTitles.push(...tracks.map(({ title }) => title));
                await state.youtubeAnswer;
                return {
                    matches: tracks.map(({ title, artist }) => ({
                        videoId: "v9",
                        title,
                        artist,
                        duration: 9,
                    })),
                };
            },
        },
    },
});

mock.module("@/lib/auth-context", {
    namedExports: { useAuth: () => ({ user: { id: state.userId } }) },
});
mock.module("@/features/library/hooks/useRemoteTrackAcquisition", {
    namedExports: {
        useRemoteTrackAcquisition: () => ({
            policy: {
                downloadsEnabled: state.downloadsEnabled,
                tidalDownloadsEnabled: false,
                requestsEnabled: false,
            },
            acquire: async () => undefined,
        }),
    },
});
mock.module("@/lib/features-context", {
    namedExports: {
        useFeatures: () => ({ streamingServiceOrder: state.serviceOrder }),
    },
});

mock.module("next/image", {
    defaultExport: (props: Record<string, unknown>) =>
        React.createElement("img", {
            src: props.src as string,
            alt: props.alt as string,
        }),
});
mock.module("next/link", {
    defaultExport: ({
        children,
        href,
        ...props
    }: {
        children: React.ReactNode;
        href: string;
        [key: string]: unknown;
    }) => React.createElement("a", { href, ...props }, children),
});
mock.module("next/navigation", {
    namedExports: {
        useRouter: () => ({
            push: (path: string) => {
                state.routed.push(path);
            },
        }),
    },
});
mock.module("@/components/ui/TidalBadge", {
    namedExports: {
        TidalBadge: () => React.createElement("span", null, "TIDAL"),
    },
});
mock.module("@/components/ui/YouTubeBadge", {
    namedExports: {
        YouTubeBadge: () => React.createElement("span", null, "YT"),
    },
});
mock.module("@/components/ui/PeerBadge", {
    namedExports: {
        PeerBadge: () => React.createElement("span", null, "PEER"),
    },
});
mock.module("@/hooks/useQueuedTrackIds", {
    namedExports: { useQueuedTrackIds: () => new Set<string>() },
});
mock.module("@tanstack/react-query", {
    namedExports: {
        useQueryClient: () => ({
            invalidateQueries: async () => undefined,
            setQueryData: () => undefined,
        }),
    },
});
mock.module("@/hooks/useTrackPreference", {
    namedExports: {
        buildPreferenceMetadata: () => undefined,
        useTrackPreference: () => ({
            signal: null,
            isLoading: false,
            isSaving: false,
            toggleLike: async () => undefined,
        }),
    },
});
mock.module("@/components/player/TrackPreferenceButtons", {
    namedExports: {
        TrackPreferenceButtons: () =>
            React.createElement("div", {
                "data-testid": "track-preference-buttons",
            }),
    },
});

after(() => {
    try {
        GlobalRegistrator.unregister();
    } catch {
        // Best-effort teardown.
    }
});

beforeEach(() => {
    state.played.length = 0;
    state.routed.length = 0;
    state.tidalAvailable = true;
    state.tidalMatches = [];
    state.serviceOrder = ["tidal", "ytmusic"];
    state.matchRequests.length = 0;
    state.statusRequests.length = 0;
    state.userId = "listener";
    state.youtubeAvailable = false;
    state.tidalAnswer = Promise.resolve();
    state.youtubeTitles.length = 0;
    state.downloadsEnabled = false;
    state.youtubeAnswer = Promise.resolve();
});

async function render(element: React.ReactElement): Promise<{
    container: HTMLElement;
    unmount: () => void;
}> {
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => {
        root.render(element);
    });
    await React.act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    return {
        container,
        unmount: () => {
            void React.act(() => {
                root.unmount();
            });
        },
    };
}

test("matched discover rows play in place with a provider badge", async () => {
    state.tidalMatches = [
        {
            id: 42,
            title: "Every Light In The House",
            artist: "Trace Adkins",
            duration: 221,
        },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Every Light In The House",
                    artist: "Trace Adkins",
                },
            ],
        }),
    );

    assert.match(container.innerHTML, /TIDAL/);
    const row = container.querySelector('[role="button"]');
    assert.ok(row, "row not found");
    await React.act(async () => {
        (row as HTMLElement).click();
    });

    assert.equal(state.routed.length, 0);
    assert.equal(state.played.length, 1);
    const played = state.played[0].tracks[0] as {
        streamSource: string;
        tidalTrackId: number;
        title: string;
    };
    assert.equal(played.streamSource, "tidal");
    assert.equal(played.tidalTrackId, 42);
    assert.equal(played.title, "Every Light In The House");
    unmount();
});

test("unmatched discover rows navigate to the artist page", async () => {
    state.tidalMatches = [null];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Unmatched Song One Of A Kind",
                    artist: "Some Artist",
                },
            ],
        }),
    );

    const row = container.querySelector('[role="button"]');
    assert.ok(row, "row not found");
    await React.act(async () => {
        (row as HTMLElement).click();
    });

    assert.equal(state.played.length, 0);
    assert.equal(state.routed.length, 1);
    assert.match(state.routed[0], /^\/artist\//);
    unmount();
});

test("a song that the search found on both services follows the playback order", async () => {
    state.serviceOrder = ["ytmusic", "tidal"];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Found Song",
                    artist: "Artist",
                    durationSec: 200,
                    tidalTrackId: 5,
                    youtubeVideoId: "v5",
                },
            ],
        }),
    );

    await React.act(async () => {
        (container.querySelector('[role="button"]') as HTMLElement).click();
    });
    const played = state.played[0].tracks[0] as Record<string, unknown>;
    assert.equal(played.streamSource, "youtube");
    assert.equal(played.youtubeVideoId, "v5");
    assert.equal(played.tidalTrackId, undefined);
    assert.equal(played.duration, 200);
    assert.deepEqual(state.matchRequests, []);
    unmount();
});

test("songs without an id are matched in the playback order", async (t) => {
    // Earlier tests left a recent "YouTube Music is off" answer in the cache.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
    state.serviceOrder = ["ytmusic", "tidal"];
    state.youtubeAvailable = true;
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Ordered Song",
                    artist: "Artist",
                },
            ],
        }),
    );

    assert.deepEqual(state.matchRequests, ["ytmusic"]);
    assert.ok(container.querySelector('[aria-label^="Play Ordered Song"]'));
    unmount();
});

test("the row menu queues the streaming copy of a song", async () => {
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Queued Song",
                    artist: "Artist",
                    tidalTrackId: 77,
                },
            ],
        }),
    );

    await React.act(async () => {
        container.querySelector<HTMLElement>('[aria-haspopup="menu"]')!.click();
    });
    const playNext = [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Play next"),
    );
    await React.act(async () => playNext!.click());

    const [queued] = state.playedNext as Record<string, unknown>[];
    assert.equal(queued.streamSource, "tidal");
    assert.equal(queued.tidalTrackId, 77);
    unmount();
});

test("another listener on this device gets matches of their own", async () => {
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const show = () =>
        render(
            React.createElement(DiscoverTracksList, {
                tracks: [
                    {
                        type: "track" as const,
                        name: "Private Match",
                        artist: "Artist",
                    },
                ],
            }),
        );
    state.tidalMatches = [
        { id: 8, title: "Private Match", artist: "Artist", duration: 1 },
    ];
    const first = await show();
    assert.ok(first.container.querySelector('[aria-label^="Play "]'));
    first.unmount();

    state.userId = "second";
    state.tidalAvailable = false;
    const second = await show();
    assert.equal(
        Boolean(second.container.querySelector('[aria-label^="Play "]')),
        false,
    );
    second.unmount();
});

test("no service is asked for a song of a listener who signed out", async (t) => {
    // Earlier tests left a recent "YouTube Music is off" answer in the cache.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 240_000 });
    let answer = () => {};
    state.tidalAnswer = new Promise((resolve) => (answer = resolve));
    state.youtubeAvailable = true;
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { searchMatchStore } = await import("../../lib/searchMatchStore");
    const { unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Signed Out Song",
                    artist: "Artist",
                },
            ],
        }),
    );
    assert.deepEqual(state.matchRequests, ["tidal"]);
    unmount();

    await React.act(async () => {
        searchMatchStore.clear();
        answer();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(state.matchRequests, ["tidal"]);
    assert.deepEqual(state.statusRequests, ["tidal"]);
});

test("lookups in line stop when the list goes away", async () => {
    let answer = () => {};
    state.tidalAnswer = new Promise((resolve) => (answer = resolve));
    const { useSearchTrackMatches } =
        await import("../../features/search/hooks/useSearchTrackMatches");
    const { searchMatchStore } = await import("../../lib/searchMatchStore");
    searchMatchStore.clear();
    const targets = Array.from({ length: 120 }, (_, index) => ({
        key: String(index),
        artist: "Artist",
        title: `Queued ${index}`,
        services: ["tidal" as const, "ytmusic" as const],
    }));
    let renderAgain = () => {};
    const List = () => {
        const [, setCount] = React.useState(0);
        renderAgain = () => setCount((count) => count + 1);
        useSearchTrackMatches([...targets]);
        return null;
    };
    state.youtubeAvailable = true;
    const first = await render(React.createElement(List));
    await React.act(async () => renderAgain());
    assert.deepEqual(state.matchRequests, ["tidal"]);
    first.unmount();
    await React.act(async () => {
        answer();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(state.matchRequests, ["tidal"]);

    // The songs that no request asked for can be looked up again.
    state.matchRequests.length = 0;
    const second = await render(React.createElement(List));
    const expected = Array.from({ length: 8 }, () => ["tidal", "ytmusic"]);
    assert.deepEqual(state.matchRequests, expected.flat());
    second.unmount();
});

test("the next service is asked only for songs that a list still shows", async () => {
    let answer = () => {};
    state.tidalAnswer = new Promise((resolve) => (answer = resolve));
    state.youtubeAvailable = true;
    const { useSearchTrackMatches } =
        await import("../../features/search/hooks/useSearchTrackMatches");
    const { searchMatchStore } = await import("../../lib/searchMatchStore");
    searchMatchStore.clear();
    const found: string[][] = [];
    const List = ({ titles }: { titles: string[] }) => {
        const targets = titles.map((title) => ({
            key: title,
            artist: "Artist",
            title,
            services: ["tidal" as const, "ytmusic" as const],
        }));
        const { matchOf } = useSearchTrackMatches(targets);
        found.push(titles.filter((_, index) => matchOf(targets[index])));
        return null;
    };
    const preview = await render(
        React.createElement(List, { titles: ["Row 1", "Row 2"] }),
    );
    preview.unmount();
    const full = await render(
        React.createElement(List, { titles: ["Row 2", "Row 3"] }),
    );
    assert.deepEqual(state.matchRequests, ["tidal", "tidal"]);

    await React.act(async () => {
        answer();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(state.youtubeTitles.sort(), ["Row 2", "Row 3"]);
    assert.deepEqual(found.at(-1), ["Row 2", "Row 3"]);
    full.unmount();
});

test("a found song plays while the next service still looks for others", async () => {
    let answer = () => {};
    state.youtubeAnswer = new Promise((resolve) => (answer = resolve));
    state.youtubeAvailable = true;
    state.tidalMatches = [
        { id: 61, title: "Quick Song", artist: "Artist", duration: 1 },
        null,
    ];
    const { useSearchTrackMatches } =
        await import("../../features/search/hooks/useSearchTrackMatches");
    const { searchMatchStore } = await import("../../lib/searchMatchStore");
    searchMatchStore.clear();
    const targets = ["Quick Song", "Slow Song"].map((title) => ({
        key: title,
        artist: "Artist",
        title,
        services: ["tidal" as const, "ytmusic" as const],
    }));
    let known: unknown[] = [];
    const List = () => {
        const { matchOf } = useSearchTrackMatches(targets);
        known = targets.map((target) => matchOf(target)?.source);
        return null;
    };
    const { unmount } = await render(React.createElement(List));
    assert.deepEqual(known, ["tidal", undefined]);
    assert.deepEqual(state.youtubeTitles, ["Slow Song"]);

    await React.act(async () => {
        answer();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(known, ["tidal", "youtube"]);
    unmount();
});

test("a miss counts only when a list still shows the song", async () => {
    let answer = () => {};
    state.tidalAnswer = new Promise((resolve) => (answer = resolve));
    const { useSearchTrackMatches } =
        await import("../../features/search/hooks/useSearchTrackMatches");
    const targets = [
        {
            key: "gone",
            artist: "Artist",
            title: "Gone During The Request",
            services: ["tidal" as const],
        },
    ];
    const List = () => {
        useSearchTrackMatches(targets);
        return null;
    };
    const show = () => render(React.createElement(List));
    (await show()).unmount();
    await React.act(async () => {
        answer();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    (await show()).unmount();
    (await show()).unmount();
    assert.deepEqual(state.matchRequests, ["tidal", "tidal"]);
});

test("a row keeps its match when another catalog adds its own copy", async () => {
    state.tidalMatches = [
        { id: 71, title: "Joined Later", artist: "Artist", duration: 1 },
    ];
    state.youtubeAvailable = true;
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const row = {
        type: "track" as const,
        id: "deezer:71",
        name: "Joined Later",
        artist: "Artist",
    };
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    const root = createRoot(container);
    const show = (track: typeof row & { youtubeVideoId?: string }) =>
        React.act(async () => {
            root.render(
                React.createElement(DiscoverTracksList, { tracks: [track] }),
            );
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
    await show(row);
    await show({ ...row, youtubeVideoId: "v71" });
    await React.act(async () =>
        container.querySelector<HTMLElement>('[role="button"]')!.click(),
    );
    const played = state.played[0].tracks[0] as Record<string, unknown>;
    assert.equal(played.tidalTrackId, 71);
    assert.deepEqual(state.matchRequests, ["tidal"]);
    await React.act(async () => root.unmount());
});

test("a row keeps its match when a catalog adds facts and the lookup fails", async () => {
    state.tidalMatches = [
        { id: 81, title: "Late Facts", artist: "Artist", duration: 200 },
    ];
    const { useSearchTrackMatches } =
        await import("../../features/search/hooks/useSearchTrackMatches");
    const target = {
        key: "late",
        artist: "Artist",
        title: "Late Facts",
        services: ["tidal" as const],
    };
    type Facts = { duration?: number; isrc?: string };
    let matched: number | undefined;
    const Row = (facts: Facts) => {
        const song = { ...target, ...facts };
        const { matchOf } = useSearchTrackMatches([song]);
        matched = matchOf(song)?.tidalTrackId;
        return null;
    };
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div"));
    const show = (facts: Facts) =>
        React.act(async () => {
            root.render(React.createElement(Row, facts));
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
    await show({});
    assert.equal(matched, 81);

    state.tidalAnswer = Promise.reject(new Error("match failed"));
    state.tidalAnswer.catch(() => undefined);
    await show({ duration: 201 });
    assert.equal(matched, 81);
    await show({ duration: 201, isrc: "GBAAA0000001" });
    assert.equal(matched, 81);
    // The new length belongs to another version.
    await show({ duration: 400 });
    assert.equal(matched, undefined);
    assert.equal(state.matchRequests.length, 4);
    await React.act(async () => root.unmount());
});

test("a song that was matched before is known without a new lookup", async () => {
    state.tidalMatches = [
        { id: 51, title: "Seen Before", artist: "Artist", duration: 1 },
    ];
    const { useSearchTrackMatches } =
        await import("../../features/search/hooks/useSearchTrackMatches");
    const target = {
        key: "seen",
        artist: "Artist",
        title: "Seen Before",
        services: ["tidal" as const],
    };
    const known: (number | undefined)[] = [];
    // A row that scrolls back is not among the looked up songs at first.
    const List = ({ lookedUp }: { lookedUp: boolean }) => {
        const { matchOf } = useSearchTrackMatches(lookedUp ? [target] : []);
        known.push(matchOf(target)?.tidalTrackId);
        return null;
    };
    const first = await render(React.createElement(List, { lookedUp: true }));
    first.unmount();
    known.length = 0;
    const back = await render(React.createElement(List, { lookedUp: false }));
    assert.equal(known[0], 51);
    back.unmount();
});

test("the preferred service is asked for a song that only the other one listed", async () => {
    state.tidalMatches = [
        {
            id: 31,
            title: "Preferred Song",
            artist: "Artist",
            album: "Studio Album",
            duration: 9,
        },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Preferred Song",
                    artist: "Artist",
                    youtubeVideoId: "v31",
                },
                {
                    type: "track" as const,
                    name: "Settled Song",
                    artist: "Artist",
                    tidalTrackId: 32,
                },
            ],
        }),
    );

    assert.deepEqual(state.matchRequests, ["tidal"]);
    await React.act(async () => {
        (container.querySelector('[role="button"]') as HTMLElement).click();
    });
    const played = state.played[0].tracks[0] as Record<string, unknown>;
    assert.equal(played.tidalTrackId, 31);
    assert.deepEqual(played.album, { title: "Studio Album" });
    unmount();
});

test("a match never swaps in another version of a song", async () => {
    state.userId = "version-listener";
    const live = {
        id: 41,
        title: "Versioned Song",
        version: "Live",
        artist: "Artist",
        duration: 200,
    };
    state.tidalMatches = [live, { ...live, id: 42 }];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Versioned Song",
                    artist: "Artist",
                },
                {
                    type: "track" as const,
                    name: "Versioned Song (Live)",
                    artist: "Artist",
                },
            ],
        }),
    );

    const labels = [...container.querySelectorAll('[role="button"]')].map(
        (row) => row.getAttribute("aria-label"),
    );
    assert.deepEqual(labels, [
        "Versioned Song: go to Artist",
        "Play Versioned Song (Live) by Artist",
    ]);
    unmount();
});

test("a known recording gives way only to the same recording", async () => {
    state.tidalMatches = [
        { id: 51, title: "Other Song", artist: "Artist", duration: 200 },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Known Song",
                    artist: "Artist",
                    durationSec: 200,
                    youtubeVideoId: "v51",
                },
            ],
        }),
    );

    await React.act(async () => {
        (container.querySelector('[role="button"]') as HTMLElement).click();
    });
    const played = state.played[0].tracks[0] as Record<string, unknown>;
    assert.equal(played.youtubeVideoId, "v51");
    unmount();
});

test("a song never plays from another artist", async () => {
    state.userId = "artist-listener";
    state.tidalMatches = [
        { id: 61, title: "Hurt", artist: "Johnny Cash", duration: 218 },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Hurt",
                    artist: "Nine Inch Nails",
                },
            ],
        }),
    );
    assert.ok(
        container.querySelector('[aria-label$=": go to Nine Inch Nails"]'),
        "the row must not play",
    );
    unmount();
});

test("a failed status check does not mark a song as unplayable", async () => {
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const show = () =>
        render(
            React.createElement(DiscoverTracksList, {
                tracks: [
                    {
                        type: "track" as const,
                        name: "Outage Song",
                        artist: "Artist",
                    },
                ],
            }),
        );
    state.userId = "outage-listener";
    state.tidalStatusFails = true;
    (await show()).unmount();
    assert.deepEqual(state.matchRequests, []);

    state.tidalStatusFails = false;
    state.tidalMatches = [
        { id: 4, title: "Outage Song", artist: "Artist", duration: 1 },
    ];
    const { container, unmount } = await show();
    assert.ok(container.querySelector('[aria-label^="Play Outage Song"]'));
    unmount();
});

test("the full song list loads on when the first page shows no new song", async (t) => {
    const original = globalThis.IntersectionObserver;
    class InView {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe() {
            this.callback(
                [{ isIntersecting: true } as IntersectionObserverEntry],
                this as never,
            );
        }
        disconnect() {}
    }
    globalThis.IntersectionObserver = InView as never;
    t.after(() => {
        globalThis.IntersectionObserver = original;
    });
    const { CatalogSongs } =
        await import("../../features/search/components/CatalogSongs");
    let loads = 0;
    const { container, unmount } = await render(
        React.createElement(CatalogSongs, {
            songs: [],
            pages: {
                isSearching: false,
                hasMore: true,
                isLoadingMore: false,
                isHolding: false,
                loadMore: () => void loads++,
                failedProviders: ["lastfm"],
            },
            showAll: true,
        }),
    );

    assert.equal(loads, 1);
    assert.match(container.textContent ?? "", /No answer from Last\.fm/);
    unmount();
});

test("discover rows always carry an overflow menu trigger", async () => {
    state.tidalMatches = [null];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Menu Song",
                    artist: "Menu Artist",
                },
            ],
        }),
    );

    const trigger = container.querySelector<HTMLElement>(
        '[aria-haspopup="menu"]',
    );
    assert.ok(trigger);
    // The server can share only library songs.
    await React.act(async () => trigger.click());
    assert.doesNotMatch(document.body.textContent ?? "", /Share/);
    unmount();
});

test("a late match does not move the download items of an open menu", async () => {
    state.downloadsEnabled = true;
    let answer = () => {};
    state.tidalAnswer = new Promise((resolve) => (answer = resolve));
    state.tidalMatches = [
        { id: 81, title: "Late Match", artist: "Artist", duration: 1 },
    ];
    const { DiscoverTracksList } =
        await import("../../features/search/components/DiscoverTracksList");
    const { container, unmount } = await render(
        React.createElement(DiscoverTracksList, {
            tracks: [
                {
                    type: "track" as const,
                    name: "Late Match",
                    artist: "Artist",
                    album: "Record",
                },
            ],
        }),
    );
    await React.act(async () =>
        container.querySelector<HTMLElement>('[aria-haspopup="menu"]')!.click(),
    );
    const items = () =>
        [...container.querySelectorAll('[role="menu"] button')].map(
            (item) => item.textContent,
        );
    const [first] = items();
    assert.match(first ?? "", /album/i);

    await React.act(async () => {
        answer();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    assert.ok(items().includes("Play next"));
    assert.equal(items()[0], first);
    unmount();
});

test("a long library list links to all songs without any catalog song", async () => {
    const { SongResults } =
        await import("../../features/search/components/SongResults");
    const song = (index: number) => ({
        id: `lt${index}`,
        title: `Library Song ${index}`,
        duration: 200,
        album: {
            id: "al1",
            title: "Library Album",
            coverUrl: null,
            artist: { id: "ar1", name: "Library Artist" },
        },
    });
    const show = async (count: number) => {
        const { container, unmount } = await render(
            React.createElement(SongResults, {
                groups: {
                    libraryTracks: Array.from({ length: count }, (_, i) =>
                        song(i),
                    ),
                    streamingTracks: [],
                    unownedDiscoverTracks: [],
                } as never,
                catalogPages: {
                    isSearching: false,
                    hasMore: false,
                    isLoadingMore: false,
                    isHolding: false,
                    loadMore: () => undefined,
                    failedProviders: [],
                },
                acquisition: { policy: {}, acquire: () => undefined } as never,
                showLibrary: true,
                showDiscover: true,
                showAll: false,
                showAllHref: "/search?view=tracks",
            }),
        );
        // A remote walks TV sections only.
        const cards = container.querySelectorAll(
            '[data-tv-section="search-library-tracks"] [data-tv-card]',
        );
        assert.equal(cards.length, 10);
        const link = container.querySelector('a[href="/search?view=tracks"]');
        unmount();
        return link !== null;
    };

    assert.equal(await show(11), true);
    assert.equal(await show(10), false);
});

test("the preview names a failed catalog when it shows every song", async () => {
    const { CatalogSongs } =
        await import("../../features/search/components/CatalogSongs");
    const show = async (count: number, hasMore: boolean) => {
        const { container, unmount } = await render(
            React.createElement(CatalogSongs, {
                songs: Array.from({ length: count }, (_, index) => ({
                    type: "track" as const,
                    name: `Song ${index}`,
                })),
                pages: {
                    isSearching: false,
                    hasMore,
                    isLoadingMore: false,
                    isHolding: false,
                    loadMore: () => undefined,
                    failedProviders: ["deezer"],
                },
                showAll: false,
            }),
        );
        const text = container.querySelector('[role="status"]')?.textContent;
        unmount();
        return /No answer from Deezer/.test(text ?? "");
    };

    assert.equal(await show(2, false), true);
    // The full list names it.
    assert.equal(await show(2, true), false);
    assert.equal(await show(11, false), false);
});

test("the song list keeps its focus when an artist arrives late", async () => {
    const { TopResultAndSongs } =
        await import("../../features/search/components/TopResultAndSongs");
    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const show = (topResult: React.ReactNode) =>
        React.act(async () =>
            root.render(
                React.createElement(TopResultAndSongs, {
                    topResult,
                    songs: React.createElement("button", null, "Song"),
                    sideBySide: topResult !== null,
                }),
            ),
        );
    await show(null);
    const song = container.querySelector("button")!;
    song.focus();
    await show(React.createElement("p", null, "Artist"));
    assert.equal(container.textContent, "ArtistSong");
    assert.equal(document.activeElement, song);
    await React.act(async () => root.unmount());
    container.remove();
});

test("library search rows render preference buttons and an overflow menu", async () => {
    const { LibraryTracksList } =
        await import("../../features/search/components/LibraryTracksList");
    const { container, unmount } = await render(
        React.createElement(LibraryTracksList, {
            tracks: [
                {
                    id: "lt1",
                    title: "Library Song",
                    duration: 200,
                    album: {
                        id: "al1",
                        title: "Library Album",
                        coverUrl: null,
                        artist: { id: "ar1", name: "Library Artist" },
                    },
                },
            ] as never,
        }),
    );

    assert.ok(
        container.querySelector('[data-testid="track-preference-buttons"]'),
        "preference buttons missing",
    );
    assert.ok(
        container.querySelector('[aria-haspopup="menu"]'),
        "overflow menu missing",
    );
    unmount();
});
