import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import type { UserSettings } from "../../features/settings/types";
import { queryKeys } from "../../lib/queryKeys";
import { USER_SETTINGS_UPDATED_EVENT } from "../../lib/userSettingsEvents";

GlobalRegistrator.register({ url: "http://localhost/settings" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

type Reply = UserSettings & { userId: string };
function stored(userId: string): Reply {
    return {
        userId,
        displayName: userId,
        playbackQuality: "low",
        loudnessMode: "track",
        shareOnlinePresence: false,
        shareListeningStatus: false,
        wifiOnly: true,
        offlineEnabled: false,
        maxCacheSizeMb: 10,
        showTidalExplore: true,
        showYtMusicExplore: true,
        ytMusicQuality: "HIGH",
        tidalStreamingQuality: "HIGH",
        hasProfilePicture: false,
    };
}
let refreshPicture: Props["onReloadSettings"];
let listener: string | null;
let session = 0;
let sharedAccount = false;
let load: () => Promise<Reply>;
let write: (changes: Partial<UserSettings>) => Promise<Reply>;
let quality: (signal: AbortSignal) => Promise<string>;
const reads: AbortSignal[] = [];
const writes: Partial<UserSettings>[] = [];
const logged: unknown[][] = [];
beforeEach(() => {
    listener = "first";
    sharedAccount = false;
    reads.length = 0;
    writes.length = 0;
    logged.length = 0;
    load = async () => stored(listener ?? "signed-out");
    quality = async () => "old";
    write = async (changes) => ({
        ...stored(listener ?? "signed-out"),
        ...changes,
    });
});
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            user: listener ? { id: listener } : null,
            isAuthenticated: !!listener,
            isLoading: false,
        }),
    },
});
mock.module("@/lib/logger", {
    exports: {
        createFrontendLogger: () => ({
            error: (...args: unknown[]) => logged.push(args),
        }),
        frontendLogger: { child: () => ({ warn: () => {} }) },
    },
});
mock.module("@/lib/audio-context", {
    exports: {
        useAudioState: () => ({
            currentTrack: { id: "local" },
            playbackType: "track",
        }),
        usePlaybackStatus: () => ({
            streamProfile: {
                trackId: "local",
                sourceType: "local",
                mode: "direct",
            },
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getLocalTrackAudioInfo: async (
                _id: string,
                {
                    playback,
                    signal,
                }: { playback: boolean; signal: AbortSignal },
            ) => ({
                codec: playback ? await quality(signal) : "source",
                bitrate: null,
                bitDepth: null,
                sampleRate: null,
                lossless: false,
            }),
            captureSession: () => {
                const owner = listener;
                const generation = session;
                return () => listener === owner && generation === session;
            },
            getSettings: (signal: AbortSignal) => {
                reads.push(signal);
                return load();
            },
            getTidalStreamingStatus: async () => ({
                enabled: true,
                available: true,
                authenticated: true,
                sharedAccount,
            }),
            updateSettings: (edits: Partial<UserSettings>) => {
                writes.push(edits);
                return write(edits);
            },
        },
    },
});
mock.module("next/navigation", {
    exports: { useSearchParams: () => new URLSearchParams() },
});
mock.module("next/dynamic", { exports: { default: () => () => null } });
mock.module("@/components/ui/GradientSpinner", {
    exports: {
        GradientSpinner: () => React.createElement("span", null, "Loading"),
    },
});
mock.module("@/features/settings/components/ui", {
    exports: {
        SettingsLayout: ({ children }: { children: React.ReactNode }) =>
            children,
    },
});
type Props = {
    settings: UserSettings;
    onUpdate: (changes: Partial<UserSettings>) => void;
    onReloadSettings: () => void;
};
function stubAccount({ settings, onUpdate }: Props) {
    return React.createElement(
        "div",
        null,
        React.createElement("span", null, settings.displayName),
        React.createElement(
            "span",
            null,
            settings.hasProfilePicture ? "With image" : "No image",
        ),
        React.createElement(
            "button",
            { onClick: () => onUpdate({ displayName: "Edited" }) },
            "Edit",
        ),
        React.createElement(
            "button",
            { onClick: () => onUpdate({ displayName: "Later" }) },
            "Edit again",
        ),
        React.createElement(
            "button",
            { onClick: () => onUpdate({ showTidalExplore: false }) },
            "Hide provider",
        ),
        React.createElement(
            "button",
            {
                onClick: () =>
                    onUpdate({
                        playbackQuality: "high",
                        tidalStreamingQuality: "LOSSLESS",
                    }),
            },
            "Change quality",
        ),
        React.createElement(
            "button",
            { onClick: () => onUpdate({ playbackQuality: "high" }) },
            "Change playback only",
        ),
    );
}
mock.module("@/features/settings/components/sections/AccountSection", {
    exports: { AccountSection: stubAccount },
});
mock.module("@/features/settings/components/sections/SocialSection", {
    exports: {
        SocialSection: ({ onReloadSettings }: Props) => {
            refreshPicture = onReloadSettings;
            return React.createElement(
                "button",
                { onClick: onReloadSettings },
                "Refresh image",
            );
        },
    },
});
mock.module("@/features/settings/components/sections/SignInSecuritySection", {
    exports: { SignInSecuritySection: () => null },
});
mock.module("@/features/settings/components/sections/PlaybackSection", {
    exports: {
        PlaybackSection: ({ tidalShared }: { tidalShared: boolean }) =>
            React.createElement(
                "span",
                null,
                tidalShared ? "Shared TIDAL" : "Personal TIDAL",
            ),
    },
});
mock.module("@/features/settings/components/sections/IntegrationsSection", {
    exports: { IntegrationsSection: () => null },
});

async function until(done: () => boolean) {
    for (let i = 0; i < 120; i++) {
        if (done()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Expected settings state was not reached");
}

async function mount(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { default: Page } = await import("../../app/settings/page");
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const element = document.createElement("div");
    const root = createRoot(element);
    const events = mock.fn();
    window.addEventListener(USER_SETTINGS_UPDATED_EVENT, events);
    const show = async () => {
        await React.act(async () =>
            root.render(
                React.createElement(
                    QueryClientProvider,
                    { client },
                    React.createElement(Page),
                ),
            ),
        );
    };
    const button = (name: string) =>
        Array.from(element.querySelectorAll("button")).find(
            (b) => b.textContent === name,
        );
    async function click(name: string) {
        const target = button(name);
        if (!target) assert.fail("Missing " + name);
        await React.act(async () => target.click());
    }
    t.after(async () => {
        window.removeEventListener(USER_SETTINGS_UPDATED_EVENT, events);
        await React.act(async () => root.unmount());
        client.clear();
    });
    await show();
    return {
        click,
        show,
        leave: () => React.act(async () => root.render(null)),
        client,
        events,
        has: (name: string) => !!button(name),
        shows: (value: string) => !!element.textContent?.includes(value),
    };
}
function privateFailure(): never {
    throw Object.assign(new Error("private-marker"), {
        data: { detail: "private-marker" },
    });
}

test("a failed first read never enables defaults and exposes a retry", async (t) => {
    load = async () => privateFailure();
    const view = await mount(t);
    assert.equal(view.has("Save"), false);
    assert.equal(view.has("Retry"), true);
    assert.equal(writes.length, 0);
    assert.equal(view.shows("private-marker"), false);
    assert.equal(JSON.stringify(logged).includes("private-marker"), false);
    load = async () => stored("first");
    await view.click("Retry");
    assert.equal(view.shows("first"), true);
    assert.equal(reads.length, 2);
});

test("the editor cancels the old listener's read and rejects a response for a different account", async (t) => {
    const old = Promise.withResolvers<Reply>();
    load = () => old.promise;
    const view = await mount(t);
    load = async () => stored("second");
    listener = "second";
    await view.show();
    assert.equal(reads[0]?.aborted, true);
    assert.equal(view.shows("second"), true);
    await React.act(async () => old.resolve(stored("first")));
    assert.equal(view.shows("first"), false);
    listener = "third";
    await view.show();
    assert.equal(view.shows("second"), false);
    assert.equal(view.has("Retry"), true);
    assert.equal(view.has("Save"), false);
});

async function mountPlayers(t: TestContext, client: QueryClient) {
    const { createRoot } = await import("react-dom/client");
    const { useStreamBitrate } = await import("../../hooks/useStreamBitrate");
    const players = createRoot(document.createElement("div"));
    const badges: (string | undefined)[] = [];
    function Player({ id }: { id: number }) {
        badges[id] = useStreamBitrate().qualityBadge?.label;
        return null;
    }
    await React.act(async () =>
        players.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(Player, { id: 0 }),
                React.createElement(Player, { id: 1 }),
            ),
        ),
    );
    t.after(async () => {
        await React.act(async () => players.unmount());
    });
    return badges;
}

test("a saved quality updates both mounted players without a track change", async (t) => {
    const { client, click } = await mount(t);
    const badges = await mountPlayers(t, client);
    await until(() => badges[0] === "OLD" && badges[1] === "OLD");
    const next = mock.fn(async () => "better");
    quality = next;
    await click("Change quality");
    await click("Save");
    await until(() => badges[0] === "BETTER" && badges[1] === "BETTER");
    assert.equal(next.mock.callCount(), 1);
});

test("a quality save cancels the pending reading and discards a late reply", async (t) => {
    const { client, click } = await mount(t);
    const pending = Promise.withResolvers<string>();
    let signal: AbortSignal | undefined;
    quality = (active) => {
        signal = active;
        return pending.promise;
    };
    const badges = await mountPlayers(t, client);
    await until(() => !!signal);
    quality = async () => "next";
    await click("Change quality");
    await click("Save");
    assert.equal(signal?.aborted, true);
    await React.act(async () => pending.resolve("previous"));
    await until(() => badges[0] === "NEXT" && badges[1] === "NEXT");
});

test("saving quality clears only this listener's affected playback readings", async (t) => {
    const { client, click } = await mount(t);
    const set = (
        id: string,
        kind: "local" | "playback" | "tidal" | "youtube",
    ) => {
        const key = queryKeys.playbackQuality(id, kind, { id: "current" });
        client.setQueryData(key, "previous");
        return () => client.getQueryData(key);
    };
    const audio = set("first", "playback");
    const source = set("first", "local");
    const tidal = set("first", "tidal");
    const yt = set("first", "youtube");
    const other = set("other", "playback");
    await click("Change quality");
    await click("Save");
    assert.equal(audio(), undefined);
    assert.equal(tidal(), undefined);
    assert.equal(source(), "previous");
    assert.equal(yt(), "previous");
    assert.equal(other(), "previous");
});

for (const shared of [true, false]) {
    test(`playback quality refreshes TIDAL readings only on a shared account (${shared})`, async (t) => {
        sharedAccount = shared;
        const { client, click, shows } = await mount(t);
        await until(() => shows(shared ? "Shared TIDAL" : "Personal TIDAL"));
        await until(
            () =>
                !!client.getQueryData(queryKeys.tidalStreamingStatus("first")),
        );
        const key = queryKeys.playbackQuality("first", "tidal", {
            id: "current",
        });
        client.setQueryData(key, "previous");
        await click("Change playback only");
        await click("Save");
        assert.equal(client.getQueryData(key), shared ? undefined : "previous");
    });
}

test("saved opt-outs supersede older preference reads even when the next settings request fails", async (t) => {
    const { client, click, events } = await mount(t);
    const visible = { showTidalExplore: true, showYtMusicExplore: true };
    const key = queryKeys.userSettings("first");
    const other = queryKeys.userSettings("other");
    client.setQueryData(key, visible);
    client.setQueryData(other, visible);
    const old = Promise.withResolvers<typeof visible>();
    let loading: AbortSignal | undefined;
    const request = client
        .fetchQuery({
            queryKey: key,
            queryFn: ({ signal }) => {
                loading = signal;
                return old.promise;
            },
        })
        .catch(() => null);
    await click("Hide provider");
    await click("Save");
    assert.equal(loading?.aborted, true);
    old.resolve(visible);
    await request;
    assert.deepEqual(writes, [{ showTidalExplore: false }]);
    assert.equal(events.mock.callCount(), 1);
    await assert.rejects(
        client.fetchQuery({
            queryKey: key,
            queryFn: privateFailure,
            staleTime: 0,
        }),
    );
    assert.deepEqual(client.getQueryData(key), {
        ...visible,
        showTidalExplore: false,
    });
    assert.deepEqual(client.getQueryData(other), visible);
});

test("switching accounts during a save retires the old result, message and player notification", async (t) => {
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    listener = "second";
    await view.show();
    assert.equal(view.shows("second"), true);
    await React.act(async () =>
        save.resolve({ ...stored("first"), displayName: "Edited" }),
    );
    assert.equal(view.shows("Edited"), false);
    assert.equal(view.shows("Saved"), false);
    assert.equal(view.events.mock.callCount(), 0);
    assert.equal(
        view.client.getQueryData(queryKeys.userSettings("first")),
        undefined,
    );
});

test("an edit survives a profile-picture refresh and a prior save finishing late", async (t) => {
    const view = await mount(t);
    await view.click("Edit");
    load = async () => ({ ...stored("first"), hasProfilePicture: true });
    await view.click("Refresh image");
    assert.equal(view.shows("Edited"), true);
    assert.equal(view.shows("With image"), true);
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    await view.click("Save");
    await view.click("Edit again");
    await React.act(async () =>
        save.resolve({
            ...stored("first"),
            displayName: "Edited",
            hasProfilePicture: undefined,
        }),
    );
    assert.equal(view.shows("Later"), true);
    assert.equal(view.shows("With image"), true);
    assert.equal(view.shows("Saved"), false);
    write = async (changes) => ({ ...stored("first"), ...changes });
    await view.click("Save");
    assert.deepEqual(writes, [
        { displayName: "Edited" },
        { displayName: "Later" },
    ]);
});

test("a failed save keeps the draft, omits private diagnostics and can be retried", async (t) => {
    write = async () => privateFailure();
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    assert.equal(view.shows("Edited"), true);
    assert.equal(view.shows("Failed to save"), true);
    assert.equal(view.shows("private-marker"), false);
    assert.equal(JSON.stringify(logged).includes("private-marker"), false);
    assert.equal(view.events.mock.callCount(), 0);
    write = async () => ({ ...stored("first"), displayName: "Confirmed" });
    await view.click("Save");
    await until(() => view.shows("Confirmed"));
    assert.equal(view.events.mock.callCount(), 1);
});
test("a stale write on a new session for the same listener never announces success", async (t) => {
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    listener = null;
    session++;
    await view.show();
    listener = "first";
    await view.show();
    await React.act(async () =>
        save.resolve({ ...stored("first"), displayName: "Edited" }),
    );
    assert.equal(view.shows("Edited"), false);
    assert.equal(view.shows("Saved"), false);
    assert.equal(view.events.mock.callCount(), 0);
});

test("saving rechecks the session that owns the displayed settings", async (t) => {
    const view = await mount(t);
    await view.click("Edit");
    session++;
    await view.click("Save");
    assert.equal(writes.length, 0);
    assert.equal(view.events.mock.callCount(), 0);
    assert.equal(view.has("Retry"), true);
});

test("a failed refresh keeps the current editor and draft until the listener leaves", async (t) => {
    const view = await mount(t);
    await view.click("Edit");
    load = async () => privateFailure();
    await view.click("Refresh image");
    assert.equal(view.shows("Edited"), true);
    assert.equal(view.has("Save"), true);
    assert.equal(view.has("Retry"), true);
    load = async () => ({ ...stored("first"), hasProfilePicture: true });
    await view.click("Retry");
    assert.equal(view.shows("With image"), true);
    assert.equal(view.shows("Edited"), true);
    assert.equal(view.has("Retry"), false);
});

test("old responses cannot confirm a submitted preference or overwrite the Explore cache", async (t) => {
    const view = await mount(t);
    write = async () => stored("another");
    await view.click("Edit");
    await view.click("Save");
    assert.equal(view.shows("Saved"), false);
    assert.equal(view.events.mock.callCount(), 0);
    assert.equal(view.shows("another"), false);
    assert.equal(
        view.client.getQueryData(queryKeys.userSettings("first")),
        undefined,
    );
});
test("returning to Settings waits for the prior save before offering another edit", async (t) => {
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    await view.leave();
    await view.show();
    assert.equal(view.has("Edit"), false);
    assert.equal(reads.length, 1);
    const confirmed = { ...stored("first"), displayName: "Edited" };
    load = async () => confirmed;
    await React.act(async () => save.resolve(confirmed));
    assert.equal(view.shows("Edited"), true);
    assert.equal(view.events.mock.callCount(), 1);
    write = async (changes) => ({ ...confirmed, ...changes });
    await view.click("Hide provider");
    await view.click("Save");
    assert.deepEqual(
        view.client.getQueryData(queryKeys.userSettings("first")),
        {
            showTidalExplore: false,
            showYtMusicExplore: true,
        },
    );
    assert.equal(view.events.mock.callCount(), 2);
});

test("returning to Settings after a rejected save reads the stored values", async (t) => {
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    await view.leave();
    await view.show();
    assert.equal(view.has("Edit"), false);
    await React.act(async () => save.reject(new Error("private-marker")));
    assert.equal(view.shows("first"), true);
    assert.equal(view.shows("Edited"), false);
    assert.equal(view.events.mock.callCount(), 0);
    assert.equal(view.shows("private-marker"), false);
});

test("a picture refresh cannot adopt a new session with the old draft", async (t) => {
    const view = await mount(t);
    await view.click("Edit");
    session++;
    await view.click("Refresh image");
    assert.equal(view.shows("Edited"), false);
    assert.equal(view.has("Save"), false);
    assert.equal(view.has("Retry"), true);
    assert.equal(reads.length, 1);
    await view.click("Retry");
    assert.equal(view.shows("first"), true);
    await view.click("Save");
    assert.equal(writes.length, 0);
    await view.click("Hide provider");
    await view.click("Save");
    assert.deepEqual(writes, [{ showTidalExplore: false }]);
});

test("an expired save cannot keep pending edits or retire a replacement editor", async (t) => {
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    await view.click("Edit again");
    session++;
    await view.click("Refresh image");
    assert.equal(view.has("Retry"), true);
    await view.click("Retry");
    assert.equal(view.shows("first"), true);
    assert.equal(view.shows("Later"), false);
    await view.click("Hide provider");
    await React.act(async () => save.resolve(stored("first")));
    assert.equal(view.has("Retry"), false);
    write = async (changes) => ({ ...stored("first"), ...changes });
    await view.click("Save");
    assert.deepEqual(writes, [
        { displayName: "Edited" },
        { showTidalExplore: false },
    ]);
    assert.equal(view.events.mock.callCount(), 1);
});

test("a replaced session while saving clears the editor before another write", async (t) => {
    const save = Promise.withResolvers<Reply>();
    write = () => save.promise;
    const view = await mount(t);
    await view.click("Edit");
    await view.click("Save");
    await view.click("Edit again");
    session++;
    await React.act(async () => save.resolve(stored("first")));
    assert.equal(view.shows("Later"), false);
    assert.equal(view.has("Retry"), true);
    assert.equal(view.events.mock.callCount(), 0);
    await view.click("Retry");
    await view.click("Save");
    assert.equal(writes.length, 1);
});
test("a picture completion after leaving Settings cannot start another read", async (t) => {
    const view = await mount(t);
    const changed = refreshPicture;
    await view.leave();
    await React.act(async () => changed());
    assert.equal(reads.length, 1);
});

test("background retries respect the cooldown and stop after recovery", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    load = async () => privateFailure();
    const view = await mount(t);
    const focus = async () =>
        React.act(async () => {
            window.dispatchEvent(new Event("focus"));
        });
    load = async () => stored("first");
    await focus();
    assert.equal(reads.length, 1);
    now += 15_000;
    await focus();
    assert.equal(reads.length, 2);
    assert.equal(view.has("Retry"), false);
    now += 15_000;
    await focus();
    assert.equal(reads.length, 2);
});
