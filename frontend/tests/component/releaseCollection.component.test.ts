import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import {
    environmentManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";
import { toast } from "sonner";
import type { ReleaseItem, ReleaseRadar } from "../../lib/api/recommendations";

GlobalRegistrator.register({ url: "http://localhost/releases" });
environmentManager.setIsServer(() => false);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const observers: IntersectionObserverCallback[] = [];
class FakeObserver {
    constructor(callback: IntersectionObserverCallback) {
        observers.push(callback);
    }
    observe() {}
    disconnect() {}
}

const viewer = {
    downloads: false,
    requests: true,
    pending: "",
    jobs: [] as { targetMbid: string; status: string }[],
};
const session = { id: 1 };
const hideRelease = mock.fn(async (_id: string) => undefined);
const unhideRelease = mock.fn(async (_id: string) => undefined);
const getReleaseCover = mock.fn(async (_release: ReleaseItem) => ({
    coverUrl: "found.jpg" as string | null,
}));
const getReleaseRadar = mock.fn(async (): Promise<ReleaseRadar> => radar());
const downloadAlbum = mock.fn();
const createRequest = mock.fn(async (_input: unknown) => ({
    status: "pending",
}));
const toastSuccess = mock.fn(
    (_message: string, _options?: { action: { onClick: () => void } }) => 1,
);
const toastError = mock.fn((_message: string) => 1);

const icon = () => React.createElement("svg");
mock.module("lucide-react", {
    namedExports: Object.fromEntries(
        [
            "Calendar",
            "Check",
            "ChevronRight",
            "Clock",
            "Disc",
            "Disc3",
            "Download",
            "Loader2",
            "Music2",
            "Pause",
            "Play",
            "Search",
            "Send",
            "X",
        ].map((name) => [name, icon]),
    ),
});
mock.module("next/image", {
    defaultExport: ({ src }: { src: string }) =>
        React.createElement("img", { src }),
});
// The real link observes the viewport too.
mock.module("next/link", {
    defaultExport: ({
        prefetch: _prefetch,
        ...props
    }: Record<string, unknown>) => React.createElement("a", props),
});
mock.method(toast, "success", toastSuccess);
mock.method(toast, "error", toastError);
mock.module("@/lib/api", {
    namedExports: {
        api: {
            getCoverArtUrl: (url: string) => `/proxied/${url}`,
            captureSession: () => {
                const started = session.id;
                return () => started === session.id;
            },
            hideRelease,
            unhideRelease,
            getReleaseCover,
            getReleaseRadar,
        },
    },
});
mock.module("@/lib/download-context", {
    namedExports: {
        useDownloadContext: () => ({
            downloadsEnabled: viewer.downloads,
            downloadStatus: { recentDownloads: viewer.jobs },
            isPendingByMbid: (mbid: string) => mbid === viewer.pending,
        }),
    },
});
mock.module("@/features/artist/hooks/useDownloadActions", {
    namedExports: { useDownloadActions: () => ({ downloadAlbum }) },
});
mock.module("@/hooks/useMusicRequests", {
    namedExports: {
        useRequestsGate: () => ({ requestsEnabled: viewer.requests }),
        useMyOpenMusicRequests: () => ({ data: ["asked"] }),
        openRequestRgMbids: (ids: string[]) => new Set(ids),
        useCreateMusicRequest: () => ({ mutateAsync: createRequest }),
    },
});
mock.module("@/components/ui/HorizontalCarousel", {
    namedExports: {
        HorizontalCarousel: ({ children }: { children?: React.ReactNode }) =>
            React.createElement("div", { "data-carousel": true }, children),
        CarouselItem: ({ children }: { children?: React.ReactNode }) =>
            React.createElement("div", null, children),
    },
});

const release = (over: Partial<ReleaseItem> = {}): ReleaseItem => ({
    id: "one",
    title: "Moon Safari",
    artistName: "Air",
    artistCredit: "Air & Beth",
    artistMbid: "artist-1",
    albumMbid: over.albumMbid ?? "one",
    type: "Album",
    releaseDate: "2020-01-16",
    coverUrl: "known.jpg",
    coverPending: false,
    status: "released",
    inLibrary: false,
    canDownload: true,
    ...over,
});
const radar = (over: Partial<ReleaseRadar> = {}): ReleaseRadar => ({
    upcoming: [],
    recent: [],
    isPending: false,
    monitoredArtistCount: 0,
    ...over,
});

let client: QueryClient;
let cleanUp: () => Promise<void> = async () => undefined;

const settle = () =>
    React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
    });

async function render(element: React.ReactElement) {
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    client = new QueryClient({
        defaultOptions: {
            // Timers of unused entries would keep the test process alive.
            queries: { gcTime: Infinity, retry: false },
            mutations: { gcTime: Infinity },
        },
    });
    await React.act(async () =>
        root.render(
            React.createElement(QueryClientProvider, { client }, element),
        ),
    );
    cleanUp = async () => {
        await React.act(async () => root.unmount());
        host.remove();
        client.clear();
    };
    await settle();
    return host;
}

async function renderShelf(releases: ReleaseItem[]) {
    const { ReleaseCollection } =
        await import("../../features/releases/components/ReleaseCollection");
    return render(
        React.createElement(ReleaseCollection, {
            label: "New releases",
            layout: "carousel",
            releases,
        }),
    );
}

async function renderPage() {
    const { default: ReleasesPage } = await import("../../app/releases/page");
    return render(React.createElement(ReleasesPage));
}

async function click(host: HTMLElement, name: string) {
    const button = [...host.querySelectorAll("button")].find(
        (candidate) =>
            candidate.textContent === name ||
            candidate.getAttribute("aria-label") === name,
    );
    assert.ok(button, `the ${name} button is missing`);
    await React.act(async () => button.click());
    await settle();
}

const actionsOf = (host: HTMLElement) =>
    [...host.querySelectorAll("a")].map(
        (card) =>
            card.querySelector("button")?.textContent ??
            card.querySelector("span")?.textContent ??
            null,
    );

beforeEach(() => {
    observers.length = 0;
    Reflect.set(globalThis, "IntersectionObserver", FakeObserver);
    Object.assign(viewer, {
        downloads: false,
        requests: true,
        pending: "",
        jobs: [],
    });
    for (const fn of [
        hideRelease,
        unhideRelease,
        getReleaseCover,
        getReleaseRadar,
        downloadAlbum,
        createRequest,
        toastSuccess,
        toastError,
    ]) {
        fn.mock.resetCalls();
    }
});
afterEach(() => cleanUp());

const EVERY_STATE = [
    release(),
    release({ albumMbid: "asked" }),
    release({ albumMbid: "soon", status: "upcoming", canDownload: false }),
    release({ albumMbid: "have", status: "available", inLibrary: true }),
];

test("shows the credit, type and day and links to the album", async () => {
    const host = await renderShelf([release()]);
    const card = host.querySelector("a");
    assert.equal(card?.getAttribute("href"), "/album/one");
    assert.equal(card?.querySelector("h3")?.textContent, "Moon Safari");
    assert.deepEqual(
        [...(card?.querySelectorAll("p") ?? [])].map((p) => p.textContent),
        ["Air & Beth", "Album • Jan 16, 2020"],
    );
});

test("offers one action that fits the viewer and the release", async () => {
    const viewers = [
        [{ downloads: true }, "Download"],
        [{ downloads: false }, "Request", "Requested"],
        [{ requests: false }, null],
    ] as const;
    for (const [change, first, second = first] of viewers) {
        Object.assign(viewer, change);
        const host = await renderShelf(EVERY_STATE);
        assert.deepEqual(actionsOf(host), [
            first,
            second,
            "Coming soon",
            "Owned",
        ]);
        await cleanUp();
    }
    cleanUp = async () => undefined;
});

test("downloads under the first artist's name", async () => {
    viewer.downloads = true;
    const host = await renderShelf([release()]);
    await click(host, "Download");
    assert.deepEqual(downloadAlbum.mock.calls[0].arguments.slice(0, 2), [
        { id: "one", title: "Moon Safari", rgMbid: "one" },
        "Air",
    ]);
});

test("does not offer a release again after its download", async () => {
    viewer.downloads = true;
    viewer.jobs = [
        { targetMbid: "ONE", status: "completed" },
        { targetMbid: "two", status: "failed" },
    ];
    getReleaseRadar.mock.mockImplementation(async () =>
        radar({ recent: [release(), release({ albumMbid: "two" })] }),
    );
    const host = await renderPage();
    assert.deepEqual(actionsOf(host), ["Owned", "Download"]);
    // The first read, and one more because of the finished download.
    assert.equal(getReleaseRadar.mock.callCount(), 2);
});

test("requests a release and reports a refusal", async () => {
    const host = await renderShelf([release()]);
    await click(host, "Request");
    assert.deepEqual(createRequest.mock.calls[0].arguments[0], {
        artistName: "Air",
        albumTitle: "Moon Safari",
        rgMbid: "one",
        artistMbid: "artist-1",
    });
    assert.match(toastSuccess.mock.calls[0].arguments[0], /admin will review/);
    createRequest.mock.mockImplementationOnce(async () => {
        throw new Error("Daily limit reached");
    });
    await click(host, "Request");
    assert.equal(toastError.mock.callCount(), 1);
});

test("keeps two running requests apart", async () => {
    const answers: (() => void)[] = [];
    const wait = () =>
        new Promise<{ status: string }>((resolve) =>
            answers.push(() => resolve({ status: "pending" })),
        );
    createRequest.mock.mockImplementationOnce(wait, 0);
    createRequest.mock.mockImplementationOnce(wait, 1);
    const host = await renderShelf([
        release(),
        release({ albumMbid: "two", title: "Two" }),
    ]);
    await click(host, "Request");
    await click(host, "Request");
    assert.deepEqual(actionsOf(host), ["Requesting...", "Requesting..."]);
    await React.act(async () => answers[0]());
    await settle();
    assert.deepEqual(actionsOf(host), ["Request", "Requesting..."]);
    await React.act(async () => answers[1]());
    await settle();
    assert.equal(toastSuccess.mock.callCount(), 2);
});

test("looks up a missing cover only once the card comes near", async () => {
    const host = await renderShelf([
        release({ coverUrl: null, coverPending: true }),
        release({ albumMbid: "none", coverUrl: null }),
    ]);
    assert.equal(getReleaseCover.mock.callCount(), 0);
    assert.equal(observers.length, 1);
    await React.act(async () =>
        observers[0](
            [{ isIntersecting: true } as IntersectionObserverEntry],
            {} as IntersectionObserver,
        ),
    );
    await settle();
    assert.equal(getReleaseCover.mock.callCount(), 1);
    assert.equal(
        host.querySelector("img")?.getAttribute("src"),
        "/proxied/found.jpg",
    );
});

test("hides a release from Release Radar and undoes it", async () => {
    getReleaseRadar.mock.mockImplementationOnce(async () =>
        radar({
            recent: [release()],
            upcoming: [release({ albumMbid: "soon", title: "Later" })],
            monitoredArtistCount: 3,
        }),
    );
    // The refresh after hiding stays open, so the change must come from here.
    getReleaseRadar.mock.mockImplementationOnce(
        () => new Promise(() => undefined),
        1,
    );
    const host = await renderPage();
    assert.match(
        host.textContent ?? "",
        /3 monitored artists • 1 upcoming • 1 recent releases/,
    );
    await click(host, "Not interested in Moon Safari");
    assert.equal(hideRelease.mock.calls[0].arguments[0], "one");
    assert.doesNotMatch(host.textContent ?? "", /Just Dropped/);
    assert.match(host.textContent ?? "", /Coming Soon/);
    const [, options] = toastSuccess.mock.calls[0].arguments;
    await React.act(async () => options?.action.onClick());
    await settle();
    assert.equal(unhideRelease.mock.calls[0].arguments[0], "one");
});

test("a list that was read before hiding cannot bring the release back", async () => {
    let finishHiding: () => void = () => undefined;
    hideRelease.mock.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                finishHiding = () => resolve(undefined);
            }),
    );
    const { useReleaseRadarQuery } =
        await import("../../features/releases/hooks/useReleases");
    let answerOld: (list: ReleaseRadar) => void = () => undefined;
    getReleaseRadar.mock.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                answerOld = resolve;
            }),
    );
    getReleaseRadar.mock.mockImplementation(async () => radar());
    const { ReleaseCollection } =
        await import("../../features/releases/components/ReleaseCollection");
    const Both = () => {
        const { data } = useReleaseRadarQuery();
        return React.createElement(
            React.Fragment,
            null,
            React.createElement(ReleaseCollection, {
                label: "Shelf",
                layout: "grid",
                releases: [release()],
            }),
            React.createElement("output", null, data?.recent.length ?? "none"),
        );
    };
    const host = await render(React.createElement(Both));
    await click(host, "Not interested in Moon Safari");
    await React.act(async () => finishHiding());
    await settle();
    await React.act(async () => answerOld(radar({ recent: [release()] })));
    await settle();
    assert.equal(host.querySelector("output")?.textContent, "0");
});

test("Release Radar has the name of its menu entry as the page title", async () => {
    getReleaseRadar.mock.mockImplementation(async () => radar());
    const host = await renderPage();
    assert.equal(host.querySelector("h1")?.textContent, "Release Radar");
});

test("Release Radar tells waiting, empty and failed apart", async () => {
    const cases: [() => Promise<ReleaseRadar>, RegExp][] = [
        [async () => radar({ isPending: true }), /Looking for releases/],
        [async () => radar(), /No releases found/],
        [
            async () => {
                throw new Error("offline");
            },
            /Failed to load releases/,
        ],
    ];
    for (const [answer, text] of cases) {
        getReleaseRadar.mock.mockImplementation(answer);
        const host = await renderPage();
        assert.match(host.textContent ?? "", text);
        assert.doesNotMatch(host.textContent ?? "", /Lidarr/);
        await cleanUp();
    }
    cleanUp = async () => undefined;
});

test("asks again soon while the first lookup runs, but not forever", async () => {
    const { countPending, nextReleaseRefresh } =
        await import("../../features/releases/hooks/useReleases");
    const waiting = { releases: [], isPending: true };
    const ready = { releases: [], isPending: false };
    const hour = 60 * 60 * 1000;
    let list = countPending(waiting, undefined);
    for (let answers = 1; answers < 20; answers += 1) {
        assert.equal(nextReleaseRefresh(list.pendingAnswers), 15_000);
        list = countPending(waiting, list);
    }
    assert.equal(nextReleaseRefresh(list.pendingAnswers), hour);
    // A later wait, such as after new picks, starts from zero.
    list = countPending(ready, list);
    assert.equal(nextReleaseRefresh(list.pendingAnswers), hour);
    list = countPending(waiting, list);
    assert.equal(nextReleaseRefresh(list.pendingAnswers), 15_000);
    assert.equal(nextReleaseRefresh(undefined), hour);
});
