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
    failedProviders: [] as "deezer"[],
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
    acquiring: Promise.resolve() as Promise<void>,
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
        },
    },
});
mock.module("@/features/library/hooks/useRemoteTrackAcquisition", {
    exports: {
        useRemoteTrackAcquisition: () => ({
            policy: state.policy,
            acquire: async (action: Record<string, unknown>) => {
                state.acquired.push(action);
                await state.acquiring;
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

async function showAlbums(albums = [album], shownPages = pages) {
    const { createRoot } = await import("react-dom/client");
    const { CatalogAlbums } =
        await import("../../features/search/components/CatalogAlbums");
    const container = document.createElement("div");
    const root = createRoot(container);
    const search = (query: string) =>
        React.act(async () =>
            root.render(
                React.createElement(CatalogAlbums, {
                    query,
                    albums,
                    pages: shownPages,
                    showAll: false,
                    showAllHref: "/search",
                }),
            ),
        );
    await search("artist");
    const buttons = [...container.querySelectorAll("button")];
    const click = (button: HTMLElement) =>
        React.act(async () => {
            button.click();
            // Let the lookup and its message finish.
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
    const leave = () => React.act(async () => root.unmount());
    return { container, buttons, click, leave, search };
}

async function showAlbum() {
    const page = await showAlbums();
    const [open, add] = page.buttons;
    return { ...page, open, add };
}

/** Hold every lookup until the test answers it. */
function holdLookups() {
    const answers: ((id: string) => void)[] = [];
    state.match = () =>
        new Promise((resolve) => {
            answers.push((rgMbid) => resolve({ rgMbid, inLibrary: false }));
        });
    return (index: number, id: string) =>
        React.act(async () => answers[index](id));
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
        "Request Record by Artist, EP • 1997",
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

test("the preview names a failed catalog when it has no albums", async () => {
    const failed = await showAlbums([], {
        ...pages,
        failedProviders: ["deezer"],
    });
    assert.match(failed.container.textContent ?? "", /Deezer/);
    assert.equal(failed.container.querySelector("[data-tv-section]"), null);
    const empty = await showAlbums([]);
    assert.equal(empty.container.textContent, "");
    // A short list has no link to the full one, which would name it.
    const short = await showAlbums([album], {
        ...pages,
        failedProviders: ["deezer"],
    });
    assert.match(short.container.textContent ?? "", /No answer from Deezer/);
});

test("the preview links to later pages when the first page adds no album", async () => {
    const later = await showAlbums([], { ...pages, hasMore: true });
    const link = later.container.querySelector("a");
    assert.equal(link?.textContent, "Show all");
    // The first answers can still bring albums while they wait for others.
    const held = await showAlbums([], {
        ...pages,
        hasMore: true,
        isHolding: true,
    });
    assert.equal(held.container.textContent, "");
});

test("no album opens after the listener left or searched again", async () => {
    const answer = holdLookups();
    const left = await showAlbum();
    await left.click(left.open);
    await left.leave();
    await answer(0, "rg-left");

    const searched = await showAlbum();
    await searched.click(searched.open);
    await searched.search("someone else");
    await answer(1, "rg-old-search");
    assert.deepEqual(state.routed, []);
});

test("the last selected album opens, also when it was pending already", async () => {
    const answer = holdLookups();
    const other = { ...album, id: "deezer:2", title: "Other" };
    const { buttons, click } = await showAlbums([album, other]);
    const [openFirst, , openSecond] = buttons;
    await click(openFirst);
    await click(openSecond);
    await click(openFirst);
    assert.equal(state.lookups.length, 2);

    await answer(1, "rg-second");
    assert.deepEqual(state.routed, []);
    await answer(0, "rg-first");
    assert.deepEqual(state.routed, ["/album/rg-first"]);
});

test("the add button keeps the focus while it works", async () => {
    const answer = holdLookups();
    const { container, add, click } = await showAlbum();
    document.body.append(container);
    add.focus();
    await click(add);
    assert.equal(add.getAttribute("aria-disabled"), "true");
    assert.equal(document.activeElement, add);
    await answer(0, "rg-1");
    container.remove();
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

/** Give a test the actions of the hook without any page around them. */
async function showActions() {
    const { useExternalAlbums } =
        await import("../../features/search/hooks/useExternalAlbums");
    let actions!: ReturnType<typeof useExternalAlbums>;
    const Probe = () => {
        const current = useExternalAlbums();
        React.useEffect(() => {
            actions = current;
        });
        return null;
    };
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div"));
    await React.act(async () => root.render(React.createElement(Probe)));
    return { actions, close: () => React.act(async () => root.unmount()) };
}

test("two songs of one album are looked up apart and add it once", async () => {
    const answer = holdLookups();
    let finish = () => {};
    state.acquiring = new Promise((resolve) => (finish = resolve));
    const { actions, close } = await showActions();
    const added = ["One", "Two"].map((track) =>
        actions.addAlbum({ artist: "Artist", title: "Record", track }),
    );
    assert.equal(state.lookups.length, 2);

    await answer(0, "rg-1");
    await answer(1, "rg-1");
    assert.equal(state.acquired.length, 1);
    finish();
    state.acquiring = Promise.resolve();
    await React.act(async () => void (await Promise.all(added)));
    await close();
});

test("an open song menu does not change when a late catalog answers", async () => {
    const { ExternalSongActions } =
        await import("../../features/search/components/ExternalSongActions");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    const root = createRoot(container);
    const track = {
        type: "track" as const,
        name: "Song",
        artist: "Artist",
        youtubeVideoId: "v1",
    };
    const show = (changes: object, key = "menu") =>
        React.act(async () =>
            root.render(
                React.createElement(ExternalSongActions, {
                    key,
                    rowKey: "row",
                    track: { ...track, ...changes },
                    match: null,
                }),
            ),
        );
    const items = () =>
        [...container.querySelectorAll("button")].map((b) => b.textContent);

    await show({});
    assert.deepEqual(items(), ["Add song to library"]);
    state.policy = { ...state.policy, downloadsEnabled: false };
    await show({});
    assert.deepEqual(items(), ["Add song to library"]);
    state.policy = { ...state.policy, downloadsEnabled: true };
    await show({ album: "Record" });
    assert.deepEqual(items(), ["Add song to library"]);
    await show({ album: "Record" }, "opened again");
    assert.deepEqual(items(), ["Add album to library", "Add song to library"]);
    await React.act(async () => root.unmount());
});

test("an open song menu downloads what the row knows at the click", async () => {
    const { ExternalSongActions } =
        await import("../../features/search/components/ExternalSongActions");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    const root = createRoot(container);
    const show = (youtubeVideoId: string | null) =>
        React.act(async () =>
            root.render(
                React.createElement(ExternalSongActions, {
                    rowKey: "changing row",
                    track: { type: "track" as const, name: "Song" },
                    match: youtubeVideoId
                        ? { source: "youtube" as const, youtubeVideoId }
                        : null,
                }),
            ),
        );
    const click = () =>
        React.act(async () => {
            container.querySelector("button")!.click();
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
    await show("first");
    // The length of the song now rules the match out.
    await show(null);
    await click();
    assert.deepEqual(state.acquired, []);
    assert.match(state.toasts[0], /no longer available/);

    await show("second");
    await click();
    const second = {
        kind: "download-youtube",
        videoId: "second",
        title: "Song",
    };
    assert.deepEqual(state.acquired, [second]);
    // The download was accepted. Another click repeats it and starts no other.
    await show("third");
    await click();
    assert.deepEqual(state.acquired, [second, second]);
    await React.act(async () => root.unmount());
});

test("an album is requested with the right that the open menu showed", async () => {
    state.policy = {
        downloadsEnabled: false,
        tidalDownloadsEnabled: false,
        requestsEnabled: true,
    };
    const { ExternalSongActions } =
        await import("../../features/search/components/ExternalSongActions");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    const root = createRoot(container);
    const show = () =>
        React.act(async () =>
            root.render(
                React.createElement(ExternalSongActions, {
                    rowKey: "row",
                    track: {
                        type: "track" as const,
                        name: "Song",
                        artist: "Artist",
                        album: "Record",
                    },
                    match: null,
                }),
            ),
        );
    await show();
    state.policy = { ...state.policy, requestsEnabled: false };
    await show();
    await React.act(async () => {
        container.querySelector("button")!.click();
        await new Promise((resolve) => setTimeout(resolve, 5));
    });
    assert.equal(state.acquired[0]?.kind, "request-album");
    await React.act(async () => root.unmount());
});

test("one row starts one download, also when the service changes between clicks", async () => {
    let finish = () => {};
    state.acquiring = new Promise((resolve) => (finish = resolve));
    const { actions, close } = await showActions();
    const title = "Song";
    const clicks = [
        actions.addSong(
            { kind: "download-youtube", videoId: "v1", title },
            "row",
        ),
        actions.addSong(
            { kind: "download-tidal", tidalTrackId: 7, title },
            "row",
        ),
        actions.addSong(
            { kind: "download-tidal", tidalTrackId: 8, title },
            "other",
        ),
    ];
    assert.deepEqual(
        state.acquired.map(({ kind }) => kind),
        ["download-youtube", "download-tidal"],
    );
    finish();
    state.acquiring = Promise.resolve();
    await React.act(async () => void (await Promise.all(clicks)));
    await close();
});

test("a title that is too long is not reported as an outage", async () => {
    state.match = async () => {
        throw Object.assign(new Error("invalid"), { status: 400 });
    };
    const { open, click } = await showAlbum();
    await click(open);
    assert.match(state.toasts[0], /too long/);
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
