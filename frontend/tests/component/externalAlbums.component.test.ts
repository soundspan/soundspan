import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { toast } from "sonner";

GlobalRegistrator.register({ url: "http://localhost/search" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const album = {
    id: "deezer:1",
    title: "Record",
    artist: "Artist",
    image: null,
    kind: "ep",
    year: 1997,
    trackCount: 4,
};
const pages = {
    isHolding: false,
    isSearching: false,
    hasMore: false,
    isLoadingMore: false,
    loadMore: () => undefined,
    failedProviders: [],
};
const state = {
    policy: {
        downloadsEnabled: true,
        tidalDownloadsEnabled: false,
        requestsEnabled: false,
    },
    match: async () => ({ rgMbid: "rg-1", inLibrary: false }),
    lookups: [] as string[],
    acquired: [] as Record<string, unknown>[],
    routed: [] as string[],
    toasts: [] as string[],
};

mock.module("@/lib/api", {
    exports: {
        hasApiErrorStatus: (error: { status?: number }, status: number) =>
            error?.status === status,
        api: {
            getCoverArtUrl: (url: string) => url,
            matchAlbum: (wanted: Record<string, string | undefined>) => {
                state.lookups.push(
                    [wanted.artist, wanted.title, wanted.kind].join("/"),
                );
                return state.match();
            },
            getTrackAlbum: async () => ({ albumTitle: "Found Record" }),
        },
    },
});
mock.module("@/features/library/hooks/useRemoteTrackAcquisition", {
    exports: {
        useRemoteTrackAcquisition: () => ({
            policy: state.policy,
            acquire: async (action: Record<string, unknown>) => {
                state.acquired.push(action);
            },
        }),
    },
});
const push = (path: string) => void state.routed.push(path);
mock.module("next/navigation", {
    exports: { useRouter: () => ({ push }) },
});
// sonner ships two builds, so a module mock can miss the one in use.
mock.method(toast, "info", (text: string) => state.toasts.push(text));
mock.method(toast, "error", (text: string, options: { description: string }) =>
    state.toasts.push(`${text}: ${options.description}`),
);

beforeEach(() => {
    state.policy = {
        downloadsEnabled: true,
        tidalDownloadsEnabled: false,
        requestsEnabled: false,
    };
    state.match = async () => ({ rgMbid: "rg-1", inLibrary: false });
    for (const list of [
        state.lookups,
        state.acquired,
        state.routed,
        state.toasts,
    ])
        list.length = 0;
});

async function showAlbum() {
    const { createRoot } = await import("react-dom/client");
    const { CatalogAlbums } =
        await import("../../features/search/components/CatalogAlbums");
    const container = document.createElement("div");
    const root = createRoot(container);
    await React.act(async () =>
        root.render(
            React.createElement(CatalogAlbums, {
                albums: [album],
                pages,
                showAll: false,
                showAllHref: "/search",
            }),
        ),
    );
    const [open, add] = [...container.querySelectorAll("button")];
    const click = (button: HTMLElement) =>
        React.act(async () => {
            button.click();
            // Let the lookup and its message finish.
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
    return { container, open, add, click };
}

test("nothing is looked up before a click, and a click opens the album page", async () => {
    const { container, open, click } = await showAlbum();
    assert.match(container.textContent ?? "", /ArtistEP • 1997/);
    assert.deepEqual(state.lookups, []);

    await click(open);
    assert.deepEqual(state.lookups, ["Artist/Record/ep"]);
    assert.deepEqual(state.routed, ["/album/rg-1"]);
    assert.deepEqual(state.acquired, []);
});

test("admins download the matched album", async () => {
    const { add, click } = await showAlbum();
    await click(add);
    assert.deepEqual(state.acquired, [
        {
            kind: "download-album",
            rgMbid: "rg-1",
            albumTitle: "Record",
            artistName: "Artist",
        },
    ]);
});

test("members request it, and viewers without either right get no button", async () => {
    state.policy = {
        downloadsEnabled: false,
        tidalDownloadsEnabled: false,
        requestsEnabled: true,
    };
    const member = await showAlbum();
    assert.equal(
        member.add.getAttribute("aria-label"),
        "Request Record by Artist",
    );
    await member.click(member.add);
    assert.equal(state.acquired[0].kind, "request-album");

    state.policy = { ...state.policy, requestsEnabled: false };
    const viewer = await showAlbum();
    assert.equal(viewer.add, undefined);
});

test("an album without a certain match, or one that is owned, is never requested", async () => {
    state.match = async () => {
        throw Object.assign(new Error("none"), { status: 404 });
    };
    const { add, click } = await showAlbum();
    await click(add);
    assert.match(state.toasts[0], /no certain match/);

    state.match = async () => ({ rgMbid: "rg-1", inLibrary: true });
    await click(add);
    assert.match(state.toasts[1], /already in the library/);
    assert.deepEqual(state.acquired, []);
});

test("a double click asks and requests once", async () => {
    const { add } = await showAlbum();
    await React.act(async () => {
        add.click();
        add.click();
        await new Promise((resolve) => setTimeout(resolve, 5));
    });
    assert.equal(state.lookups.length, 1);
    assert.equal(state.acquired.length, 1);
});

test("the album of a song without one is looked up only for the original", async () => {
    const { createRoot } = await import("react-dom/client");
    const { useExternalAlbums } =
        await import("../../features/search/hooks/useExternalAlbums");
    let add: ReturnType<typeof useExternalAlbums>["addAlbumOfSong"] | undefined;
    function Probe() {
        const { addAlbumOfSong } = useExternalAlbums();
        React.useEffect(() => {
            add = addAlbumOfSong;
        });
        return null;
    }
    const root = createRoot(document.createElement("div"));
    await React.act(async () => root.render(React.createElement(Probe)));
    const song = { type: "track" as const, artist: "Artist" };

    await React.act(() => add!({ ...song, name: "Hurt (Live)" }));
    assert.deepEqual(state.lookups, []);
    assert.match(state.toasts[0], /no certain match/);

    await React.act(() => add!({ ...song, name: "Hurt" }));
    assert.deepEqual(state.lookups, ["Artist/Found Record/"]);
    assert.equal(state.acquired[0].albumTitle, "Found Record");
    await React.act(async () => root.unmount());
});

test("an outage is not reported as a missing album", async () => {
    state.match = async () => {
        throw Object.assign(new Error("busy"), { status: 503 });
    };
    const { open, click } = await showAlbum();
    await click(open);
    assert.match(state.toasts[0], /did not answer/);
    assert.deepEqual(state.routed, []);
});
