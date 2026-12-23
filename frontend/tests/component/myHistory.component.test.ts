import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    environmentManager,
    focusManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";
import type {
    ListeningStatistics,
    PlayHistoryEntry,
    StatisticsRecording,
} from "../../lib/api/plays";

GlobalRegistrator.register({ url: "http://localhost/my-history" });
environmentManager.setIsServer(() => false);
(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type PlayedQueue = { ids: string[]; startIndex: number };

const state = {
    address: "",
    listeners: new Set<() => void>(),
    recent: async (): Promise<PlayHistoryEntry[]> => [],
    statistics: async (_query: object): Promise<ListeningStatistics> =>
        statistics(),
    queries: [] as object[],
    recentLimits: [] as number[],
    cleared: [] as string[],
    queues: [] as PlayedQueue[],
};

function navigate(href: string): void {
    state.address = href.split("?")[1] ?? "";
    state.listeners.forEach((notify) => notify());
}

const router = { push: (href: string) => navigate(href) };
const subscribe = (notify: () => void) => {
    state.listeners.add(notify);
    return () => state.listeners.delete(notify);
};
const icon = () => React.createElement("svg");
const nothing = () => null;

mock.module("next/navigation", {
    namedExports: {
        useRouter: () => router,
        useSearchParams: () => {
            const address = React.useSyncExternalStore(
                subscribe,
                () => state.address,
            );
            return new URLSearchParams(address);
        },
    },
});
mock.module("next/link", {
    defaultExport: ({
        href,
        children,
    }: {
        href: string;
        children: React.ReactNode;
    }) => React.createElement("a", { href }, children),
});
mock.module("lucide-react", {
    namedExports: Object.fromEntries(
        [
            "AlertTriangle",
            "AudioLines",
            "BarChart3",
            "CalendarDays",
            "Check",
            "ChevronDown",
            "ChevronRight",
            "GripVertical",
            "History",
            "Loader2",
            "Music",
            "Network",
            "Play",
            "X",
        ].map((name) => [name, icon]),
    ),
});
mock.module("@/lib/api", {
    namedExports: {
        api: {
            getRecentPlays: (limit: number) => {
                state.recentLimits.push(limit);
                return state.recent();
            },
            getListeningStatistics: (query: object) => {
                state.queries.push(query);
                return state.statistics(query);
            },
            clearPlayHistory: async (range: string) => {
                state.cleared.push(range);
                return { success: true, range, deletedCount: 2 };
            },
            getPlayHistorySummary: async () => ({
                allTime: 2,
                last7Days: 2,
                last30Days: 2,
                last365Days: 2,
            }),
            getCoverArtUrl: (id: string) => `cover:${id}`,
            getBrowseImageUrl: (url: string) => `browse:${url}`,
        },
    },
});
const auth = { user: { id: "alice" }, isAuthenticated: true };
mock.module("@/lib/auth-context", { namedExports: { useAuth: () => auth } });
const controls = {
    playTracks: (tracks: Array<{ id: string }>, startIndex: number) =>
        state.queues.push({ ids: tracks.map(({ id }) => id), startIndex }),
};
mock.module("@/lib/audio-controls-context", {
    namedExports: { useAudioControls: () => controls },
});
const toasts = { toast: { success: () => undefined } };
mock.module("@/lib/toast-context", {
    namedExports: { useToast: () => toasts },
});
const together = { isInGroup: false, isLoading: false };
mock.module("@/lib/listen-together-context", {
    namedExports: { useListenTogether: () => together },
});
const session = { activeOrPending: false };
mock.module("@/lib/listen-together-session", {
    namedExports: {
        isListenTogetherActiveOrPending: () => session.activeOrPending,
    },
});
const audioState = { currentTrack: null };
mock.module("@/lib/audio-state-context", {
    namedExports: { useAudioState: () => audioState },
});
const queuedIds = new Set<string>();
mock.module("@/hooks/useQueuedTrackIds", {
    namedExports: { useQueuedTrackIds: () => queuedIds },
});
mock.module("@/hooks/useTrackPreference", {
    namedExports: { buildPreferenceMetadata: () => ({}) },
});
mock.module("@/components/ui/CachedImage", {
    namedExports: { CachedImage: nothing },
});
mock.module("@/components/ui/TrackOverflowMenu", {
    namedExports: {
        TrackOverflowMenu: ({ track }: { track: { id: string } }) =>
            React.createElement("i", { "data-menu": track.id }),
    },
});
mock.module("@/components/player/TrackPreferenceButtons", {
    namedExports: { TrackPreferenceButtons: nothing },
});

function recording(
    id: string,
    overrides: Partial<StatisticsRecording> = {},
): StatisticsRecording {
    return {
        id,
        title: `Title ${id}`,
        artistName: "Artist",
        albumTitle: "Album",
        source: "local",
        plays: 3,
        lastPlayedAt: "2026-01-02T00:00:00.000Z",
        playback: { isPlayable: true, reason: null, message: null },
        track: { id, title: `Title ${id}`, duration: 100 },
        ...overrides,
    };
}

const deleted = recording("deleted", {
    source: "unknown",
    playback: {
        isPlayable: false,
        reason: "recording_deleted",
        message: "Gone",
    },
    track: null,
});

function statistics(
    overrides: Partial<ListeningStatistics> = {},
): ListeningStatistics {
    return {
        period: {
            kind: "30d",
            year: null,
            timezone: "UTC",
            start: null,
            end: null,
            firstDay: null,
            lastDay: null,
        },
        history: { firstDay: "2024-05-01" },
        totals: {
            plays: 1234,
            recordings: 3,
            artists: 1,
            albums: 1,
            listeningDays: 2,
        },
        trend: {
            unit: "day",
            buckets: [
                { label: "2026-01-01", plays: 0 },
                { label: "2026-01-02", plays: 7 },
            ],
        },
        sources: { local: 6, peer: 0, tidal: 0, youtube: 0, unknown: 1 },
        top: {
            recordings: [recording("one"), deleted, recording("two")],
            artists: [
                { id: "artist", name: "Artist", artistId: "a1", plays: 7 },
            ],
            albums: [],
        },
        discoveries: { count: 8, recordings: [recording("one")] },
        coverage: { played: 1, total: 4 },
        dataQuality: { playsWithoutRecording: 1, playsNamedBySnapshot: 1 },
        ...overrides,
    };
}

const emptyStatistics = () =>
    statistics({
        totals: {
            plays: 0,
            recordings: 0,
            artists: 0,
            albums: 0,
            listeningDays: 0,
        },
    });

const play = (id: string, trackId: string, rest: object = {}) => ({
    id,
    playedAt: "2026-01-01T00:00:00.000Z",
    track: { id: trackId, title: `Title ${trackId}`, duration: 100, ...rest },
});

let unmount: () => Promise<void> = async () => undefined;

async function mount(element: React.ReactElement) {
    const { createRoot } = await import("react-dom/client");
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () =>
        root.render(
            React.createElement(QueryClientProvider, { client }, element),
        ),
    );
    unmount = async () => {
        await React.act(async () => root.unmount());
        client.clear();
        container.remove();
    };
    return { client, container };
}

async function settle(done: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 50 && !done(); attempt += 1) {
        await React.act(
            async () => new Promise((resolve) => setTimeout(resolve, 5)),
        );
    }
    assert.ok(done(), "the page did not reach the expected state");
}

async function mountPage(address = "") {
    state.address = address;
    const { default: MyHistoryPage } =
        await import("../../app/my-history/page");
    const { client, container } = await mount(
        React.createElement(MyHistoryPage),
    );
    const text = () => container.textContent ?? "";
    const button = (name: string) =>
        [...container.querySelectorAll("button")].find(
            (element) =>
                (element.getAttribute("aria-label") ?? element.textContent) ===
                name,
        );
    const click = async (name: string) => {
        const target = button(name);
        assert.ok(target, `no button named ${name}`);
        await React.act(async () => target.click());
    };
    return { client, container, text, button, click };
}

beforeEach(() => {
    state.recent = async () => [];
    state.statistics = async () => statistics();
    state.queries = [];
    state.recentLimits = [];
    state.cleared = [];
    state.queues = [];
    Object.assign(together, { isInGroup: false, isLoading: false });
    session.activeOrPending = false;
});

afterEach(() => unmount());

after(() => {
    try {
        GlobalRegistrator.unregister();
    } catch {
        // Best-effort teardown.
    }
});

test("recent plays ask for no more than the server returns and claim no total", async () => {
    state.recent = async () =>
        Array.from({ length: 200 }, (_unused, index) =>
            play(`p${index}`, "same"),
        );
    const page = await mountPage();
    await settle(() => page.text().includes("Recently Played"));

    assert.deepEqual(state.recentLimits, [200]);
    assert.match(page.text(), /Your latest 200 plays/);
    assert.doesNotMatch(page.text(), /200 played tracks/);
});

test("a removed track stays listed but cannot be played", async () => {
    const playback = {
        isPlayable: false,
        reason: "track_removed",
        message: "Removed",
    };
    state.recent = async () => [
        play("p1", "gone", { playback }),
        play("p2", "kept"),
    ];
    const page = await mountPage();
    await settle(() => page.text().includes("Title gone"));
    const row = (id: string) =>
        page.container.querySelector<HTMLElement>(`[data-track-id="${id}"]`);

    assert.match(row("gone")?.textContent ?? "", /REMOVED/);
    assert.equal(row("gone")?.getAttribute("aria-disabled"), "true");
    assert.equal(
        page.container.querySelectorAll('[data-menu="gone"]').length,
        0,
    );
    await React.act(async () => row("gone")?.click());
    assert.deepEqual(state.queues, []);
    await React.act(async () => row("kept")?.click());
    assert.deepEqual(state.queues, [{ ids: ["kept"], startIndex: 0 }]);
});

test("a song of an offline peer names the peer and cannot be played", async () => {
    const peer = (online: boolean) => ({
        streamSource: "peer",
        peer: { id: "p", name: "Attic", online },
    });
    const playback = {
        isPlayable: false,
        reason: "peer_offline",
        message: "Offline",
    };
    state.recent = async () => [
        play("p1", "offline", { ...peer(false), playback }),
        play("p2", "online", peer(true)),
    ];
    const page = await mountPage();
    await settle(() => page.text().includes("Title offline"));
    const row = page.container.querySelector<HTMLElement>(
        '[data-track-id="offline"]',
    );

    assert.match(row?.textContent ?? "", /OFFLINE.*Attic/);
    await React.act(async () => row?.click());
    assert.deepEqual(state.queues, []);
    assert.equal(
        page.container.querySelectorAll('[data-menu="offline"]').length,
        0,
    );
});

test("a click in Recent queues the history around the song outside a group", async () => {
    state.recent = async () => [play("p1", "a"), play("p2", "b")];
    const page = await mountPage();
    await settle(() => page.text().includes("Title b"));
    await React.act(async () =>
        page.container
            .querySelector<HTMLElement>('[data-track-id="b"]')
            ?.click(),
    );
    assert.deepEqual(state.queues, [{ ids: ["a", "b"], startIndex: 1 }]);
});

for (const [name, enter] of [
    ["active", () => (together.isInGroup = true)],
    ["loading", () => (together.isLoading = true)],
    ["pending", () => (session.activeOrPending = true)],
] as const) {
    test(`a click in Recent shares one song while a group is ${name}`, async () => {
        enter();
        state.recent = async () => ["a", "b", "c"].map((id) => play(id, id));
        const page = await mountPage();
        await settle(() => page.text().includes("Title b"));
        await React.act(async () =>
            page.container
                .querySelector<HTMLElement>('[data-track-id="b"]')
                ?.click(),
        );
        assert.deepEqual(state.queues, [{ ids: ["b"], startIndex: 0 }]);
    });

    test(`a click in Statistics shares one song while a group is ${name}`, async () => {
        enter();
        const page = await mountPage("view=statistics");
        await settle(() => page.text().includes("Top recordings"));
        await page.click("Play Title two");
        assert.deepEqual(state.queues, [{ ids: ["two"], startIndex: 0 }]);
    });

    test(`highlights stay private while a group is ${name}`, async () => {
        enter();
        const page = await mountPage("view=year&year=2025");
        await settle(() => page.text().includes("Your 2025"));

        assert.equal(page.button("Play highlights")?.disabled, true);
        assert.match(page.text(), /Not available in Listen Together/);
        await page.click("Play Title one");
        assert.deepEqual(state.queues, [{ ids: ["one"], startIndex: 0 }]);
    });
}

test("highlights check for a group again when they are clicked", async () => {
    const page = await mountPage("view=year&year=2025");
    await settle(() => page.text().includes("Your 2025"));
    session.activeOrPending = true;
    await page.click("Play highlights");
    assert.deepEqual(state.queues, []);
});

test("statistics show counts, a text table and no control for a deleted track", async () => {
    const page = await mountPage("view=statistics");
    await settle(() => page.text().includes("Top recordings"));

    assert.deepEqual(state.queries, [{ period: "30d" }]);
    assert.match(page.text(), /1,234/);
    assert.match(page.text(), /1 of 4 library recordings \(25%\)/);
    assert.match(page.text(), /Minutes are not reported/);
    const cells = [...page.container.querySelectorAll("tbody tr")].map(
        (rowElement) => rowElement.textContent,
    );
    assert.equal(cells.length, 2);
    assert.match(cells[1] ?? "", /7$/);

    assert.match(page.text(), /Title deletedArtist · AlbumNot stored any more/);
    assert.equal(page.button("Play Title deleted"), undefined);
    await page.click("Play Title two");
    assert.deepEqual(state.queues, [{ ids: ["two"], startIndex: 0 }]);
});

test("view and period controls are native buttons with a pressed state", async () => {
    const page = await mountPage();
    await page.click("Statistics");
    assert.equal(state.address, "view=statistics");
    await settle(() => page.text().includes("Top recordings"));
    assert.equal(
        page.button("Statistics")?.getAttribute("aria-pressed"),
        "true",
    );
    assert.equal(page.button("Statistics")?.tabIndex, 0);

    await page.click("All time");
    await settle(() => state.queries.length === 2);
    assert.deepEqual(state.queries[1], { period: "all" });
});

test("the year in review reads its year from the address and plays highlights", async () => {
    const page = await mountPage("view=year&year=2025");
    await settle(() => page.text().includes("Your 2025"));

    assert.deepEqual(state.queries, [{ period: "year", year: 2025 }]);
    assert.match(page.text(), /most played artist was Artist/);
    const select = page.container.querySelector("select");
    assert.equal(select?.value, "2025");
    assert.equal(select?.options[select.options.length - 1]?.value, "2024");
    await page.click("Play highlights");
    assert.deepEqual(state.queues, [{ ids: ["one", "two"], startIndex: 0 }]);
});

test("empty periods and years say so", async () => {
    state.statistics = async () => emptyStatistics();
    const page = await mountPage("view=statistics");
    await settle(() => page.text().includes("No plays in this period"));
    await page.click("Year in review");
    await settle(() => page.text().includes("No plays in "));
    assert.equal(page.button("Play highlights"), undefined);
});

test("a failed read offers a retry", async () => {
    state.statistics = async () => {
        throw Object.assign(new Error("boom"), { status: 500 });
    };
    const page = await mountPage("view=statistics");
    await settle(() => page.text().includes("Failed to load your statistics"));

    state.statistics = async () => statistics();
    await page.click("Retry");
    await settle(() => page.text().includes("Top recordings"));
});

for (const [view, address, content] of [
    ["Recent", "", "Title kept"],
    ["Statistics", "view=statistics", "Top recordings"],
    ["the year in review", "view=year&year=2025", "Your 2025"],
] as const) {
    test(`a failed refresh keeps ${view} and offers a retry`, async () => {
        state.recent = async () => [play("p1", "kept")];
        const page = await mountPage(address);
        await settle(() => page.text().includes(content));
        const { recent, statistics: loadStatistics } = state;
        const fail = async () => {
            throw Object.assign(new Error("boom"), { status: 500 });
        };
        state.recent = fail;
        state.statistics = fail;
        await React.act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });
        focusManager.setFocused(undefined);
        await settle(() => page.text().includes("Could not refresh"));
        assert.ok(page.text().includes(content));

        Object.assign(state, { recent, statistics: loadStatistics });
        await page.click("Retry");
        await settle(() => !page.text().includes("Could not refresh"));
        assert.ok(page.text().includes(content));
    });
}

test("a server without statistics is named as the cause", async () => {
    state.statistics = async () => {
        throw Object.assign(new Error("Not found"), { status: 404 });
    };
    const page = await mountPage("view=statistics");
    await settle(() => page.text().includes("cannot compute statistics yet"));
});

test("statistics are read again when the tab regains focus", async () => {
    const page = await mountPage("view=statistics");
    await settle(() => page.text().includes("Top recordings"));
    await React.act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
    });
    await settle(() => state.queries.length === 2);
    focusManager.setFocused(undefined);
});

test("clearing history drops cached plays and cancels running reads", async () => {
    const { PlaybackHistorySection } =
        await import("../../features/settings/components/sections/PlaybackHistorySection");
    const { queryKeys } = await import("../../lib/queryKeys");
    const { client, container } = await mount(
        React.createElement(PlaybackHistorySection),
    );
    const cachedKey = queryKeys.recentPlays("alice", 200);
    const runningKey = queryKeys.listeningStatistics(
        "alice",
        { period: "30d" },
        "UTC",
    );
    client.setQueryData(cachedKey, [play("p1", "a")]);
    client.setQueryData(["other"], "kept");
    let finishRead: (value: string) => void = () => undefined;
    const running = client
        .fetchQuery({
            queryKey: runningKey,
            queryFn: () =>
                new Promise<string>((resolve) => {
                    finishRead = resolve;
                }),
        })
        .catch(() => "cancelled");

    const checkbox = container.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
    );
    await React.act(async () => checkbox?.click());
    const clear = [...container.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Clear History",
    );
    await React.act(async () => clear?.click());
    await settle(() => client.getQueryData(cachedKey) === undefined);
    finishRead("stale");
    await running;

    assert.deepEqual(state.cleared, ["30d"]);
    assert.equal(client.getQueryData(runningKey), undefined);
    assert.equal(client.getQueryData(["other"]), "kept");
});
