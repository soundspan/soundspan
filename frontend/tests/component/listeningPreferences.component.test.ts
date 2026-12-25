import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    onlineManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";
import React from "react";
import { queryKeys } from "../../lib/queryKeys";

GlobalRegistrator.register({ url: "http://localhost/listening-preferences" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

type Saved = {
    status: string | null;
    artists: object[];
    genres: { genre: string; label: string }[];
};
type Choices = { artists: { artistId?: string }[]; genres: string[] };

const pending: Saved = { status: "PENDING", artists: [], genres: [] };
const library = {
    artists: [
        { value: "a1", label: "Portishead", local: true },
        { value: "a2", label: "Tricky", local: false },
    ],
    genres: [{ value: "dub", label: "Dub", local: true }],
};
const server = {
    accounts: {} as Record<string, Saved>,
    library: library as Record<string, object[]>,
    save: undefined as ((choices: Choices) => Promise<Saved>) | undefined,
    read: undefined as (() => Promise<Saved>) | undefined,
    skip: undefined as (() => Promise<void>) | undefined,
    reset: undefined as (() => Promise<void>) | undefined,
    recommend: undefined as
        | ((signal: AbortSignal) => Promise<{ artists: { id: string }[] }>)
        | undefined,
    artwork: undefined as
        ((signal: AbortSignal) => Promise<{ tracks: object[] }>) | undefined,
    skipFails: false,
    previews: [] as object[],
};
// Hooks must return the same object on every render, as the real ones do.
const users = {
    alice: { user: { id: "alice" }, isAuthenticated: true, isLoading: false },
    bob: { user: { id: "bob" }, isAuthenticated: true, isLoading: false },
};
let account: keyof typeof users = "alice";
const visited: string[] = [];
const router = { push: (path: string) => visited.push(path) };
const played: unknown[][] = [];
const controls = { playTracks: (...args: unknown[]) => played.push(args) };
const toast = { success: () => undefined, error: () => undefined };

const api = {
    captureSession: () => {
        const owner = account;
        return () => owner === account;
    },
    getListeningPreferences: () =>
        server.read?.() ?? Promise.resolve(server.accounts[account]),
    saveListeningPreferences: async (choices: Choices) => {
        const owner = account;
        assert.ok(server.save, "Unexpected save");
        const saved = await server.save(choices);
        server.accounts[owner] = saved;
        return saved;
    },
    skipListeningPreferences: async () => {
        await server.skip?.();
        if (server.skipFails) throw new Error("offline");
        server.accounts[account] = { ...pending, status: "SKIPPED" };
    },
    getRecommendationsForYou: (_limit: number, signal: AbortSignal) =>
        server.recommend?.(signal) ?? Promise.resolve({ artists: [] }),
    resetListeningPreferences: async () => {
        await server.reset?.();
        server.accounts[account] = { ...pending, status: "SKIPPED" };
    },
    getListeningOptions: async (kind: string, { q }: { q: string }) => ({
        items: server.library[kind].filter((item) =>
            JSON.stringify(item).toLowerCase().includes(q.toLowerCase()),
        ),
        nextCursor: null,
    }),
    getRadioTracks: (
        _type: string,
        _value: string | undefined,
        _limit: number,
        signal: AbortSignal,
    ) => {
        assert.ok(server.artwork, "Unexpected radio read");
        return server.artwork(signal);
    },
    getCoverArtUrl: (id: string) => `http://localhost/${id}.jpg`,
    previewListeningChoices: async () => server.previews,
};

mock.module("@/lib/api", { exports: { api } });
mock.module("@/lib/auth-context", {
    exports: { useAuth: () => users[account] },
});
mock.module("@/lib/audio-controls-context", {
    exports: { useAudioControls: () => controls },
});
mock.module("next/navigation", { exports: { useRouter: () => router } });
mock.module("sonner", { exports: { toast } });

beforeEach(() => {
    account = "alice";
    visited.length = 0;
    played.length = 0;
    server.accounts = { alice: pending, bob: pending };
    server.library = library;
    server.save = undefined;
    server.read = undefined;
    server.skip = undefined;
    server.reset = undefined;
    server.recommend = undefined;
    server.artwork = undefined;
    server.skipFails = false;
    server.previews = [];
});

const savedFrom = ({ artists, genres }: Choices): Saved => ({
    status: "COMPLETED",
    artists: artists.map(({ artistId }) => ({
        preferenceId: `row-${artistId}`,
        artistId,
        name: artistId,
        available: true,
    })),
    genres: genres.map((genre) => ({ genre, label: genre })),
});

async function until(check: () => boolean, what: string) {
    for (let i = 0; i < 200; i++) {
        if (check()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail(`Did not happen: ${what}`);
}

const buttons = () => Array.from(document.querySelectorAll("button"));
const nameOf = (node: Element) =>
    node.getAttribute("aria-label") ?? node.textContent;
const findButton = (name: string) =>
    buttons().find((node) => nameOf(node) === name);
const shows = (text: string) =>
    Boolean(document.body.textContent?.includes(text));

/** React Query notifies observers in a later task. */
const settle = () =>
    React.act(async () => {
        await wait(5);
    });

async function press(name: string) {
    await until(() => Boolean(findButton(name)), `button ${name}`);
    await React.act(async () => {
        findButton(name)?.focus();
        findButton(name)?.click();
    });
    await settle();
}

async function type(text: string) {
    const input = document.querySelector("input");
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
    )?.set;
    await React.act(async () => {
        setter?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

async function mount(t: TestContext, kind: "page" | "card") {
    const { createRoot } = await import("react-dom/client");
    const Page = (await import("../../app/listening-preferences/page")).default;
    const { TastePromptCard } =
        await import("../../features/listening-preferences/components/TastePromptCard");
    const node = document.body.appendChild(document.createElement("div"));
    const root = createRoot(node);
    const { makeQueryClient } = await import("../../lib/query-client");
    const client = makeQueryClient();
    client.setDefaultOptions({
        ...client.getDefaultOptions(),
        queries: { retry: false, gcTime: Infinity },
    });
    const show = (target: "page" | "card" | null) =>
        React.act(async () => {
            const content =
                target &&
                React.createElement(target === "page" ? Page : TastePromptCard);
            root.render(
                React.createElement(QueryClientProvider, { client }, content),
            );
        });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
        node.remove();
    });
    await show(kind);
    return { show, client };
}

/** Render a second view that shares the query client. */
async function attach(
    t: TestContext,
    client: QueryClient,
    View: () => React.ReactNode,
) {
    const { createRoot } = await import("react-dom/client");
    const node = document.body.appendChild(document.createElement("div"));
    const root = createRoot(node);
    t.after(async () => {
        await React.act(async () => root.unmount());
        node.remove();
    });
    await React.act(async () =>
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(View),
            ),
        ),
    );
}

test("a failed save keeps the draft across navigation and a retry stores it", async (t) => {
    const { show } = await mount(t, "page");
    server.save = async () => {
        throw new Error("offline");
    };
    await press("Portishead");
    await press("Dub");
    await press("Save");
    await until(() => shows("Your choices are still here"), "save error");
    await show(null);
    await show("page");
    assert.ok(findButton("Remove Portishead"));
    const sent: Choices[] = [];
    server.save = async (choices) => {
        sent.push(choices);
        return savedFrom(choices);
    };
    await press("Save");
    await until(() => Boolean(findButton("Reset")), "saved state");
    assert.deepEqual(sent, [
        { artists: [{ artistId: "a1" }], genres: ["dub"] },
    ]);
    assert.ok(!findButton("Skip for now"));
});

test("a rejected choice is marked in words and can be removed", async (t) => {
    await mount(t, "page");
    server.save = async () => {
        throw Object.assign(new Error("conflict"), {
            status: 409,
            data: { artistIds: ["a1"], preferenceIds: [], genres: [] },
        });
    };
    await press("Portishead");
    await press("Save");
    await press("Remove Portishead, not in your library");
    assert.ok(shows("0 artists and 0 genres selected"));
    assert.equal(findButton("Try saving again")?.disabled, true);
});

test("two picks made before the next render are both kept", async (t) => {
    await mount(t, "page");
    await until(() => Boolean(findButton("Dub")), "library");
    await React.act(async () => {
        findButton("Portishead")?.click();
        findButton("Dub")?.click();
    });
    await settle();
    assert.ok(shows("1 artist and 1 genre selected"));
});

test("picks stay visible while searching and removal keeps keyboard focus", async (t) => {
    await mount(t, "page");
    await press("Portishead");
    assert.equal(
        findButton("Portishead")?.getAttribute("aria-pressed"),
        "true",
    );
    assert.ok(findButton("Portishead")?.querySelector("svg"));
    await type("tric");
    await until(() => !findButton("Portishead"), "filtered artists");
    assert.equal(
        findButton("TrickyPeer")?.getAttribute("aria-pressed"),
        "false",
    );
    assert.match(
        document.querySelector("[role=status]")?.textContent ?? "",
        /1 artist and 0 genres/,
    );
    await press("Remove Portishead");
    assert.equal(
        document.activeElement?.getAttribute("aria-label"),
        "Your choices",
    );
});

test("skip leaves the page and hides the Home card", async (t) => {
    const { show } = await mount(t, "page");
    await press("Skip for now");
    await until(() => visited.length > 0, "navigation");
    assert.deepEqual(visited, ["/"]);
    await show("card");
    assert.equal(shows("Pick a few artists or genres"), false);
});

test("the Home card shows only for a pending setup and survives a failed skip", async (t) => {
    server.skipFails = true;
    const { show } = await mount(t, "card");
    await press("Skip");
    await until(() => findButton("Skip")?.disabled === false, "skip settled");
    assert.ok(shows("Pick a few artists or genres"));
    account = "bob";
    server.accounts.bob = { ...pending, status: null };
    await show("card");
    assert.equal(shows("Pick a few artists or genres"), false);
});

test("a read that started before a save cannot restore the old choices", async (t) => {
    const { client } = await mount(t, "page");
    await press("Portishead");
    let answer: (saved: Saved) => void = () => undefined;
    server.read = () =>
        new Promise((resolve) => {
            answer = resolve;
        });
    await React.act(async () => {
        void client.invalidateQueries({
            queryKey: queryKeys.listeningPreferences("alice"),
        });
    });
    server.save = async (choices) => savedFrom(choices);
    await press("Save");
    await until(() => Boolean(findButton("Reset")), "saved state");
    await React.act(async () => answer(pending));
    await settle();
    assert.ok(shows("1 artist and 0 genres selected"));
    assert.ok(!findButton("Skip for now"));
});

test("one write at a time: every action waits for the pending one", async (t) => {
    server.accounts.alice = {
        ...savedFrom({ artists: [], genres: ["dub"] }),
        status: "PENDING",
    };
    await mount(t, "page");
    const names = ["Save", "Skip for now", "Reset"];
    const disabled = () => names.map((name) => findButton(name)?.disabled);
    await until(() => Boolean(findButton("Reset")), "actions");
    assert.deepEqual(disabled(), [false, false, false]);
    let fail: () => void = () => undefined;
    const hang = () =>
        new Promise<never>((_, reject) => {
            fail = () => reject(new Error("offline"));
        });
    server.skip = hang;
    await press("Skip for now");
    assert.deepEqual(disabled(), [true, true, true]);
    await React.act(async () => fail());
    await settle();
    assert.deepEqual(disabled(), [false, false, false]);
    server.save = hang;
    await press("Save");
    assert.deepEqual(disabled(), [true, true, true]);
    await React.act(async () => fail());
    await settle();
    names[0] = "Try saving again";
    assert.deepEqual(disabled(), [false, false, false]);
});

test("a pending write keeps the page and the Home card locked after leaving", async (t) => {
    const { show } = await mount(t, "page");
    let finish: () => void = () => undefined;
    server.skip = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    await press("Portishead");
    await press("Skip for now");
    await show("card");
    assert.equal(findButton("Skip")?.disabled, true);
    await show("page");
    await until(() => Boolean(findButton("Save")), "editor");
    assert.equal(findButton("Save")?.disabled, true);
    assert.equal(findButton("Skip for now")?.disabled, true);
    await React.act(async () => finish());
    await settle();
    assert.ok(!findButton("Skip for now"));
    assert.deepEqual(visited, []);
    await press("Portishead");
    assert.equal(findButton("Save")?.disabled, false);
});

test("reset and skip keep their result when the next read fails", async (t) => {
    const offline = () => Promise.reject(new Error("offline"));
    server.accounts.alice = savedFrom({ artists: [], genres: ["dub"] });
    const { show, client } = await mount(t, "page");
    server.reset = async () => {
        server.read = offline;
    };
    await press("Reset");
    const confirm = buttons().filter((node) => nameOf(node) === "Reset");
    await React.act(async () => confirm.at(-1)?.click());
    await until(() => shows("0 artists and 0 genres selected"), "cleared");
    await settle();
    assert.ok(!findButton("Remove dub"));

    await show(null);
    client.setQueryData(queryKeys.listeningPreferences("alice"), pending);
    await show("card");
    await press("Skip");
    await until(() => !shows("Pick a few artists or genres"), "card hidden");
});

test("recommendations read before a save cannot replace the new ones", async (t) => {
    const { useRecommendationsQuery } = await import("../../hooks/useQueries");
    const Shelf = () => {
        const { data } = useRecommendationsQuery(10);
        const names = data?.artists.map((artist) => artist.id).join() ?? "none";
        return React.createElement("p", null, `Shelf: ${names}`);
    };
    const { show, client } = await mount(t, "page");
    let answerOld: (page: { artists: { id: string }[] }) => void = () =>
        undefined;
    const signals: AbortSignal[] = [];
    server.recommend = (signal) => {
        signals.push(signal);
        return signals.length === 1
            ? new Promise((resolve) => {
                  answerOld = resolve;
              })
            : Promise.resolve({ artists: [{ id: "new" }] });
    };
    await attach(t, client, Shelf);
    assert.ok(shows("Shelf: none"));
    server.save = async (choices) => savedFrom(choices);
    await show("page");
    await press("Portishead");
    await press("Save");
    await until(() => shows("Shelf: new"), "new recommendations");
    await React.act(async () => answerOld({ artists: [{ id: "old" }] }));
    await settle();
    assert.ok(shows("Shelf: new"));
    assert.equal(signals[0].aborted, true);
});

test("a save makes both release lists read again", async (t) => {
    const { client } = await mount(t, "page");
    const lists = [queryKeys.newReleases(), queryKeys.releaseRadar()];
    for (const key of lists) client.setQueryData(key, { releases: [] });
    server.save = async (choices) => savedFrom(choices);
    await press("Portishead");
    await press("Save");
    const isOutdated = () =>
        lists.every((key) => client.getQueryState(key)?.isInvalidated);
    await until(isOutdated, "outdated release lists");
});

test("Favorites artwork read before a save cannot replace the new one", async (t) => {
    const { RadioStationMosaic } =
        await import("../../app/radio/RadioStationMosaic");
    const cover = (coverArt: string) => ({
        tracks: [
            {
                id: coverArt,
                artist: { id: "artist", name: "Artist" },
                album: { id: coverArt, title: "Album", coverArt },
            },
        ],
    });
    const { client } = await mount(t, "page");
    let answerOld: (page: { tracks: object[] }) => void = () => undefined;
    const signals: AbortSignal[] = [];
    server.artwork = (signal) => {
        signals.push(signal);
        return signals.length === 1
            ? new Promise((resolve) => {
                  answerOld = resolve;
              })
            : Promise.resolve(cover("new"));
    };
    await attach(t, client, () =>
        React.createElement(RadioStationMosaic, {
            filter: { type: "favorites" },
        }),
    );
    const artwork = () =>
        JSON.stringify(
            client.getQueriesData({
                queryKey: queryKeys.radioMosaicType("favorites"),
            }),
        );
    server.save = async (choices) => savedFrom(choices);
    await press("Portishead");
    await press("Save");
    await until(() => artwork().includes("new"), "new artwork");
    await React.act(async () => answerOld(cover("old")));
    await settle();
    assert.ok(!artwork().includes("old"));
    assert.equal(signals[0].aborted, true);
});

test("a successful reset clears an earlier save error", async (t) => {
    server.accounts.alice = savedFrom({ artists: [], genres: ["dub"] });
    await mount(t, "page");
    server.save = async () => {
        throw new Error("offline");
    };
    await press("Portishead");
    await press("Save");
    await until(() => shows("Your choices are still here"), "save error");
    await press("Reset");
    const confirm = buttons().filter((node) => nameOf(node) === "Reset");
    await React.act(async () => confirm.at(-1)?.click());
    await until(() => shows("0 artists and 0 genres selected"), "cleared");
    await settle();
    assert.ok(!shows("Your choices are still here"));
    assert.ok(findButton("Save"));
});

test("a reset confirmed offline fails and is never sent on reconnect", async (t) => {
    t.after(() => onlineManager.setOnline(true));
    server.accounts.alice = savedFrom({ artists: [], genres: ["dub"] });
    await mount(t, "page");
    await press("Portishead");
    let attempts = 0;
    server.reset = async () => {
        attempts += 1;
        if (!onlineManager.isOnline()) throw new Error("offline");
    };
    onlineManager.setOnline(false);
    await press("Reset");
    const confirm = buttons().filter((node) => nameOf(node) === "Reset");
    await React.act(async () => confirm.at(-1)?.click());
    await settle();
    assert.equal(attempts, 1);
    await React.act(async () => onlineManager.setOnline(true));
    await settle();
    assert.equal(attempts, 1);
    assert.equal(server.accounts.alice.status, "COMPLETED");
    assert.ok(findButton("Remove Portishead"));
    assert.equal(findButton("Save")?.disabled, false);
});

test("picks cannot change while a reset is pending", async (t) => {
    server.accounts.alice = savedFrom({ artists: [], genres: ["dub"] });
    await mount(t, "page");
    let finish: () => void = () => undefined;
    server.reset = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    await press("Reset");
    const confirm = buttons().filter((node) => nameOf(node) === "Reset");
    await React.act(async () => confirm.at(-1)?.click());
    await settle();
    const locked = () =>
        ["Portishead", "Dub", "Remove dub"].map(
            (name) => findButton(name)?.disabled,
        );
    assert.deepEqual(locked(), [true, true, true]);
    await React.act(async () => finish());
    await until(() => shows("0 artists and 0 genres selected"), "cleared");
    await press("Portishead");
    assert.ok(findButton("Remove Portishead"));
});

test("an account switch hides the draft and ignores a late save", async (t) => {
    const { show } = await mount(t, "page");
    let finish: (saved: Saved) => void = () => undefined;
    server.save = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    await press("Portishead");
    await press("Save");
    account = "bob";
    await show("page");
    await until(() => Boolean(findButton("Portishead")), "library for bob");
    assert.ok(!findButton("Remove Portishead"));
    await React.act(async () =>
        finish(savedFrom({ artists: [{ artistId: "a1" }], genres: [] })),
    );
    assert.ok(shows("0 artists and 0 genres selected"));
    assert.ok(findButton("Skip for now"));
});

test("an empty library explains itself and can be checked again", async (t) => {
    server.library = { artists: [], genres: [] };
    await mount(t, "page");
    await until(() => shows("There is no music to choose from yet"), "notice");
    assert.ok(findButton("Skip for now"));
    server.library = library;
    await press("Check again");
    await until(() => Boolean(findButton("Portishead")), "scanned library");
});

test("a preview plays its tracks, keeps peer music labelled and expires with the picks", async (t) => {
    server.previews = [
        {
            id: "t1",
            title: "Roads",
            artist: { name: "Portishead" },
            album: { title: "Dummy" },
            duration: 300,
            peer: { id: "p", name: "Family", online: true },
        },
    ];
    await mount(t, "page");
    await press("Portishead");
    await press("Preview choices");
    await press("Play preview");
    assert.deepEqual(played, [[server.previews, 0]]);
    assert.ok(shows("Family"));
    await press("Dub");
    assert.ok(!findButton("Play preview"));
});

test("reset asks first, then clears the saved choices", async (t) => {
    server.accounts.alice = savedFrom({ artists: [], genres: ["dub"] });
    await mount(t, "page");
    await press("Reset");
    assert.ok(shows("Your history, likes and playlists stay as they are"));
    assert.equal(server.accounts.alice.status, "COMPLETED");
    const confirm = buttons().filter((node) => nameOf(node) === "Reset");
    await React.act(async () => confirm.at(-1)?.click());
    await until(() => shows("0 artists and 0 genres selected"), "cleared");
    assert.equal(server.accounts.alice.status, "SKIPPED");
});
