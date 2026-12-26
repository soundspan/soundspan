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
import type { SuggestedArtist } from "../../lib/api/recommendations";

GlobalRegistrator.register({ url: "http://localhost/explore" });
environmentManager.setIsServer(() => false);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type ToastOptions = { action: { label: string; onClick: () => void } };

const observers: { callback: IntersectionObserverCallback }[] = [];
class FakeObserver {
    constructor(public callback: IntersectionObserverCallback) {
        observers.push(this);
    }
    observe() {}
    disconnect() {}
}

const session = { id: 1 };
const hideSuggestion = mock.fn(async (_id: string) => undefined);
const unhideSuggestion = mock.fn(async (_id: string) => undefined);
const getSuggestionImage = mock.fn(async (_id: string) => ({
    coverArt: "found.jpg" as string | null,
}));
const toastSuccess = mock.fn((_message: string, _options: ToastOptions) => 1);
const toastError = mock.fn((_message: string) => 1);

mock.module("lucide-react", {
    namedExports: {
        Music: () => React.createElement("svg", { "data-icon": "music" }),
        X: () => React.createElement("svg", { "data-icon": "x" }),
    },
});
mock.module("next/image", {
    defaultExport: ({ src }: { src: string }) =>
        React.createElement("img", { src }),
});
// The real link observes the viewport too.
mock.module("next/link", {
    defaultExport: (props: Record<string, unknown>) =>
        React.createElement("a", props),
});
// sonner ships separate CJS and ESM builds, so patch the shared object.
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
            hideSuggestion,
            unhideSuggestion,
            getSuggestionImage,
        },
    },
});
mock.module("@/components/ui/HorizontalCarousel", {
    namedExports: {
        HorizontalCarousel: ({ children }: { children?: React.ReactNode }) =>
            React.createElement("div", null, children),
        CarouselItem: ({ children }: { children?: React.ReactNode }) =>
            React.createElement("div", null, children),
    },
});

const suggestion = (over: Partial<SuggestedArtist> = {}): SuggestedArtist => ({
    id: "s1",
    name: "Zero 7",
    mbid: null,
    coverArt: "known.jpg",
    coverPending: false,
    reason: "played",
    reasonArtist: "Air",
    ...over,
});

const FOR_YOU = ["recommendations", "for-you", 20];
let client: QueryClient;
let cleanUp: () => Promise<void> = async () => undefined;

async function render(artists: SuggestedArtist[]) {
    const { act } = React;
    const { createRoot } = await import("react-dom/client");
    const { RecommendedArtistsGrid } =
        await import("../../features/home/components/RecommendedArtistsGrid");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    client = new QueryClient({
        defaultOptions: {
            // Timers of unused entries would keep the test process alive.
            queries: { gcTime: Infinity },
            mutations: { gcTime: Infinity },
        },
    });
    client.setQueryData(FOR_YOU, { artists });
    await act(async () =>
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(RecommendedArtistsGrid, { artists }),
            ),
        ),
    );
    cleanUp = async () => {
        await act(async () => root.unmount());
        host.remove();
        client.clear();
    };
    return host;
}

const settle = () =>
    React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
    });

async function clickHide(host: HTMLElement) {
    const button = host.querySelector<HTMLButtonElement>(
        '[aria-label="Not interested in Zero 7"]',
    );
    assert.ok(button !== null, "the hide button is missing");
    await React.act(async () => button.click());
    await settle();
}

const shelfIds = () =>
    client
        .getQueryData<{ artists: SuggestedArtist[] }>(FOR_YOU)
        ?.artists.map(({ id }) => id);

beforeEach(() => {
    observers.length = 0;
    Reflect.set(globalThis, "IntersectionObserver", FakeObserver);
    for (const fn of [
        hideSuggestion,
        unhideSuggestion,
        getSuggestionImage,
        toastSuccess,
        toastError,
    ]) {
        fn.mock.resetCalls();
    }
});
afterEach(() => cleanUp());

test("links to the artist page and says why the artist is suggested", async () => {
    const mbid = "b49b81cc-d5b7-4bdd-aadb-385df8de69a6";
    const host = await render([
        suggestion({ mbid }),
        suggestion({ id: "s2", name: "AC/DC", reason: "liked" }),
        suggestion({ id: "s3", name: "C", reason: "picked" }),
        suggestion({ id: "s4", name: "D", reason: "library" }),
    ]);
    const links = [...host.querySelectorAll("a")];
    assert.deepEqual(
        links.slice(0, 2).map((link) => link.getAttribute("href")),
        [`/artist/${mbid}`, "/artist/AC%2FDC"],
    );
    assert.deepEqual(
        links.map((link) => link.querySelector("p")?.textContent),
        [
            "Because you play Air",
            "Because you like Air",
            "Because you picked Air",
            "Because Air is in your library",
        ],
    );
});

test("looks up a missing picture only once the card comes near", async () => {
    const host = await render([
        suggestion({ coverArt: null, coverPending: true }),
        suggestion({ id: "none", coverArt: null }),
    ]);
    assert.equal(getSuggestionImage.mock.callCount(), 0);
    assert.equal(observers.length, 1);

    await React.act(async () =>
        observers[0].callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            observers[0] as unknown as IntersectionObserver,
        ),
    );
    await settle();
    assert.deepEqual(
        getSuggestionImage.mock.calls.map(({ arguments: [id] }) => id),
        ["s1"],
    );
    assert.equal(
        host.querySelector("img")?.getAttribute("src"),
        "/proxied/found.jpg",
    );
});

test("hiding an artist and undoing it refresh Trending Now", async () => {
    const key = ["recommendations", "trending"];
    const isStale = () => client.getQueryState(key)?.isInvalidated;
    const host = await render([suggestion()]);
    client.setQueryData(key, { songs: [] });
    await clickHide(host);
    assert.equal(isStale(), true);
    client.setQueryData(key, { songs: [] });
    const [, options] = toastSuccess.mock.calls[0].arguments;
    await React.act(async () => options.action.onClick());
    await settle();
    assert.equal(isStale(), true);
});

test("hides an artist and undoes it from the toast", async () => {
    const host = await render([suggestion(), suggestion({ id: "s2" })]);
    await clickHide(host);
    assert.equal(hideSuggestion.mock.calls[0].arguments[0], "s1");
    assert.deepEqual(shelfIds(), ["s2"]);
    assert.equal(document.activeElement?.getAttribute("role"), "group");

    const [message, options] = toastSuccess.mock.calls[0].arguments;
    assert.equal(message, "Zero 7 will not be suggested again");
    await React.act(async () => options.action.onClick());
    await settle();
    assert.equal(unhideSuggestion.mock.calls[0].arguments[0], "s1");
});

test("leaves the next listener's session alone", async () => {
    const host = await render([suggestion()]);
    await clickHide(host);
    const [, options] = toastSuccess.mock.calls[0].arguments;
    session.id += 1;
    await React.act(async () => options.action.onClick());
    await settle();
    assert.equal(unhideSuggestion.mock.callCount(), 0);
});

test("keeps the artist when hiding fails", async () => {
    hideSuggestion.mock.mockImplementationOnce(async () => {
        throw new Error("offline");
    });
    const host = await render([suggestion()]);
    await clickHide(host);
    assert.deepEqual(shelfIds(), ["s1"]);
    assert.equal(toastSuccess.mock.callCount(), 0);
    assert.equal(
        toastError.mock.calls[0].arguments[0],
        "Could not hide Zero 7",
    );
});
