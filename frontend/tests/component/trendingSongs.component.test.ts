import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import React, { act } from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { TrendingSong } from "../../lib/api/recommendations";
import type { SearchProviderMatch } from "../../lib/searchMatchStore";

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface Target {
    title: string;
    services: readonly string[];
    duration?: number;
    isrc?: string;
}
type Played = { id: string; title: string; streamSource?: string };

const state = {
    isNear: true,
    order: ["tidal", "ytmusic"],
    asked: [] as Target[],
    matches: new Map<string, SearchProviderMatch>(),
    played: [] as { tracks: Played[]; index: number }[],
    routed: [] as string[],
    menus: new Map<string, Record<string, unknown>>(),
};

mock.module("@/hooks/useNearViewport", {
    namedExports: {
        useNearViewport: () => ({
            ref: { current: null },
            isNear: state.isNear,
        }),
    },
});
mock.module("@/features/search/hooks/useSearchTrackMatches", {
    namedExports: {
        useSearchTrackMatches: (targets: Target[]) => {
            state.asked = targets;
            return {
                matchOf: ({ title }: Target) =>
                    state.matches.get(title) ?? null,
            };
        },
    },
});
mock.module("@/lib/features-context", {
    namedExports: {
        useFeatures: () => ({ streamingServiceOrder: state.order }),
    },
});
mock.module("@/lib/audio-controls-context", {
    namedExports: {
        useAudioControls: () => ({
            playTracks: (tracks: Played[], index: number) =>
                state.played.push({ tracks, index }),
        }),
    },
});
mock.module("@/lib/api", {
    namedExports: { api: { getCoverArtUrl: (url: string) => `cover:${url}` } },
});
mock.module("next/navigation", {
    namedExports: {
        useRouter: () => ({ push: (path: string) => state.routed.push(path) }),
    },
});
mock.module("next/image", {
    defaultExport: ({ src, alt }: { src: string; alt: string }) =>
        React.createElement("img", { src, alt }),
});
mock.module("@/components/ui/TrackOverflowMenu", {
    namedExports: {
        TrackOverflowMenu: (
            props: { track: Played } & Record<string, unknown>,
        ) => {
            state.menus.set(props.track.title, props);
            return null;
        },
    },
});
mock.module("@/features/search/components/ExternalSongActions", {
    namedExports: { ExternalSongActions: () => null },
});

const song = (
    title: string,
    libraryTrack: TrendingSong["libraryTrack"] = null,
): TrendingSong => ({
    id: `air|${title}`,
    title,
    artist: "Air",
    album: null,
    durationSec: 200,
    isrc: "FRZ119800010",
    coverUrl: "https://covers/1.jpg",
    libraryTrack,
});
const owned = (title: string, extra: object = {}) =>
    ({
        id: `library-${title}`,
        title,
        duration: 201,
        artist: { id: "air", name: "Air" },
        album: { id: "album", title: "Album", coverArt: "own-cover" },
        ...extra,
    }) as TrendingSong["libraryTrack"];

let unmount: (() => void) | null = null;

async function render(songs: TrendingSong[]) {
    const { createRoot } = await import("react-dom/client");
    const { TrendingSongs } =
        await import("../../features/explore/components/TrendingSongs");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => root.render(React.createElement(TrendingSongs, { songs })));
    unmount = () => {
        act(() => root.unmount());
        container.remove();
    };
    const click = (label: string) =>
        act(() =>
            container
                .querySelector<HTMLElement>(`[aria-label="${label}"]`)!
                .click(),
        );
    return { container, click };
}

beforeEach(() => {
    state.isNear = true;
    state.order = ["tidal", "ytmusic"];
    state.asked = [];
    state.matches.clear();
    state.played = [];
    state.routed = [];
    state.menus.clear();
});
afterEach(() => unmount?.());
after(() => GlobalRegistrator.unregister());

test("asks the services in the admin's order, only for songs outside the library", async () => {
    state.order = ["ytmusic", "tidal"];
    await render([song("Owned", owned("Owned")), song("Other")]);
    assert.deepEqual(
        state.asked.map(({ title, services, duration, isrc }) => ({
            title,
            services,
            duration,
            isrc,
        })),
        [
            {
                title: "Other",
                services: ["ytmusic", "tidal"],
                duration: 200,
                isrc: "FRZ119800010",
            },
        ],
    );
});

test("asks no service before the row comes near the viewport", async () => {
    state.isNear = false;
    const { container } = await render([song("Other")]);
    assert.deepEqual(state.asked, []);
    assert.match(container.textContent ?? "", /Other/);
});

test("plays the clicked song and only the playable songs after it", async () => {
    state.matches.set("Streamed", { source: "tidal", tidalTrackId: 7 });
    const { click } = await render([
        song("Before", owned("Before")),
        song("Owned", owned("Owned")),
        song("Nowhere"),
        song("Streamed"),
    ]);
    click("Play Owned by Air");
    assert.equal(state.played.length, 1);
    const [{ tracks, index }] = state.played;
    assert.equal(index, 0);
    assert.deepEqual(
        tracks.map(({ id, streamSource }) => [id, streamSource]),
        [
            ["library-Owned", undefined],
            ["tidal:7", "tidal"],
        ],
    );
});

test("opens the artist when no source has the song", async () => {
    const { click } = await render([song("Nowhere")]);
    click("Nowhere: go to Air");
    assert.deepEqual(state.played, []);
    assert.deepEqual(state.routed, ["/artist/Air"]);
});

test("shows the library cover and names the server of a peer's copy", async () => {
    const peer = { id: "peer", name: "Friend", online: true };
    const { container } = await render([
        song("Owned", owned("Owned", { source: "federated", peer })),
        song("Other"),
    ]);
    const covers = [...container.querySelectorAll("img")].map((image) =>
        image.getAttribute("src"),
    );
    assert.deepEqual(covers, ["cover:own-cover", "cover:https://covers/1.jpg"]);
    assert.match(container.textContent ?? "", /Friend/);
});

test("offers library actions for library songs only", async () => {
    await render([song("Owned", owned("Owned")), song("Other")]);
    const ownedMenu = state.menus.get("Owned");
    const otherMenu = state.menus.get("Other");
    assert.equal(ownedMenu?.isShareable, true);
    assert.equal(ownedMenu?.showMatchVibe, true);
    assert.equal(ownedMenu?.extraItemsBefore, null);
    assert.equal(otherMenu?.isShareable, false);
    assert.equal(otherMenu?.showAddToQueue, false);
    assert.ok(otherMenu?.extraItemsBefore);
});

test("shows nine songs first, and all of them on request", async () => {
    const { container } = await render(
        Array.from({ length: 12 }, (_, index) => song(`Song ${index}`)),
    );
    const rows = () => container.querySelectorAll("[data-tv-card]").length;
    const toggle = () =>
        container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    assert.equal(rows(), 9);
    act(() => toggle().click());
    assert.equal(rows(), 12);
    assert.equal(toggle().textContent, "Show less");
    act(() => toggle().click());
    assert.equal(rows(), 9);
});

test("goes on with the songs that the short list does not show", async () => {
    state.matches.set("Song 11", { source: "tidal", tidalTrackId: 7 });
    const { click } = await render(
        Array.from({ length: 12 }, (_, index) =>
            song(`Song ${index}`, index === 8 ? owned("Song 8") : null),
        ),
    );
    click("Play Song 8 by Air");
    assert.deepEqual(
        state.played[0].tracks.map(({ title }) => title),
        ["Song 8", "Song 11"],
    );
});

test("needs no button for a short list", async () => {
    const { container } = await render([song("Only")]);
    assert.equal(container.querySelector("button[aria-expanded]"), null);
});
