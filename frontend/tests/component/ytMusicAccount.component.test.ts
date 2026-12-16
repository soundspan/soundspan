import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { queryKeys } from "../../lib/queryKeys";

GlobalRegistrator.register({ url: "http://localhost/settings" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const settings = {
    playbackQuality: "high",
    loudnessMode: "off",
    shareOnlinePresence: false,
    shareListeningStatus: false,
    wifiOnly: false,
    offlineEnabled: false,
    maxCacheSizeMb: 1,
    showYtMusicExplore: true,
    showTidalExplore: true,
    ytMusicQuality: "HIGH",
    tidalStreamingQuality: "HIGH",
} as const;
const publicStatus = {
    enabled: true,
    available: true,
    authenticated: false,
    credentialsConfigured: true,
};
const linked = { ...publicStatus, authenticated: true };
const device = {
    verification_url: "https://www.google.com/device",
    device_code: "fixture-device",
    user_code: "fixture-user",
    interval: 1,
    expires_in: 60,
};
let account: string | null;
let status: () => Promise<unknown>;
let clear: () => Promise<unknown>;
let initiate: () => Promise<unknown>;
let exchange: () => Promise<unknown>;
const statuses: AbortSignal[] = [];
const diagnostics: unknown[][] = [];
let revision = 0;

beforeEach(() => {
    account = "one";
    revision++;
    statuses.length = 0;
    diagnostics.length = 0;
    status = async () => publicStatus;
    clear = async () => {
        status = async () => publicStatus;
        return { success: true };
    };
    initiate = async () => device;
    exchange = async () => {
        status = async () => linked;
        return { status: "success" };
    };
});
const log = (...args: unknown[]) => diagnostics.push(args);
mock.module("@/lib/logger", {
    exports: {
        createFrontendLogger: () => ({ error: log, warn: log }),
        frontendLogger: { child: () => ({ warn: log }), error: log },
    },
});
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({
            user: account ? { id: account } : null,
            isAuthenticated: !!account,
            isLoading: false,
        }),
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            captureSession: () => {
                const active = revision;
                return () => active === revision;
            },
            getTidalStreamingStatus: async () => linked,
            getYtMusicStatus: (signal: AbortSignal) => {
                statuses.push(signal);
                return status();
            },
            clearYtMusicAuth: () => clear(),
            initiateYtMusicAuth: () => initiate(),
            pollYtMusicAuth: () => exchange(),
        },
    },
});

async function until(check: () => boolean) {
    for (let i = 0; i < 500; i++) {
        if (check()) return;
        await React.act(async () => {
            await wait(5);
        });
    }
    assert.fail("Account state did not settle");
}

async function press(node: HTMLElement, label: string) {
    const button = Array.from(node.querySelectorAll("button")).find(
        (b) => b.textContent === label,
    );
    assert.ok(button, "Expected " + label);
    await React.act(async () => button.click());
}

async function mount(
    t: TestContext,
    copy: () => Promise<void> = async () => undefined,
) {
    const { createRoot } = await import("react-dom/client");
    const { useRemoteProviderConnections } =
        await import("../../hooks/useRemoteProviderConnections");
    const { useYtMusicAuth } =
        await import("../../components/player/hooks/usePlaybackAccounts");
    const { YouTubeMusicCard } =
        await import("../../features/settings/components/sections/YouTubeMusicSection");
    const node = document.createElement("div");
    const root = createRoot(node);
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const open = t.mock.method(window, "open", () => null);
    const clipboard = t.mock.method(navigator.clipboard, "writeText", copy);
    const personal = { current: false };
    let available = false;
    function Probe() {
        useYtMusicAuth(personal);
        available = useRemoteProviderConnections().youtube;
        return React.createElement(YouTubeMusicCard, {
            settings,
            onUpdate: () => {},
        });
    }
    const render = () =>
        React.act(async () => {
            root.render(
                React.createElement(
                    QueryClientProvider,
                    { client },
                    React.createElement(Probe),
                ),
            );
        });
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
    });
    await render();
    return {
        node,
        client,
        open,
        clipboard,
        personal,
        available: () => available,
        render,
    };
}

test("one shared read distinguishes public playback from personal access on link and unlink", async (t) => {
    const { node, client, personal, available, open } = await mount(t);
    await until(() => available());
    assert.equal(statuses.length, 1);
    assert.equal(personal.current, false);
    await press(node, "Connect");
    await until(() => personal.current);
    assert.equal(open.mock.calls[0].arguments[0], device.verification_url);
    assert.equal(statuses.length, 2);
    client.setQueryData(queryKeys.browseYtMusicMixes(), ["private"]);
    client.setQueryData(queryKeys.browseTidalAll(), ["other"]);
    await press(node, "Disconnect");
    await until(() => !personal.current && available());
    assert.equal(statuses.length, 3);
    assert.equal(
        client.getQueryData(queryKeys.browseYtMusicMixes()),
        undefined,
    );
    assert.deepEqual(client.getQueryData(queryKeys.browseTidalAll()), [
        "other",
    ]);
    assert.match(node.textContent ?? "", /Show on Explore/);
});

test("signing out drops the player flag and does not trigger an anonymous request", async (t) => {
    status = async () => linked;
    const { node, personal, render, available } = await mount(t);
    await until(() => personal.current);
    const previous = statuses.length;
    account = null;
    revision++;
    await render();
    assert.equal(personal.current, false);
    assert.equal(available(), false);
    assert.doesNotMatch(node.textContent ?? "", /Disconnect|Streaming Quality/);
    assert.equal(statuses.length, previous);
});

test("a late status cannot activate the player after an account switch", async (t) => {
    const late = Promise.withResolvers<unknown>();
    status = () => late.promise;
    const { node, personal, render, available } = await mount(t);
    account = "two";
    revision++;
    status = async () => publicStatus;
    await render();
    await React.act(async () => late.resolve(linked));
    await until(() => available());
    assert.equal(statuses[0]?.aborted, true);
    assert.equal(personal.current, false);
    assert.doesNotMatch(node.textContent ?? "", /Disconnect|Streaming Quality/);
});

test("background status checks retain the same listener until a negative reply", async (t) => {
    status = async () => linked;
    const { client, personal, available, node } = await mount(t);
    await until(() => personal.current);
    const late = Promise.withResolvers<unknown>();
    status = () => late.promise;
    await React.act(async () => {
        void client.refetchQueries({
            queryKey: queryKeys.ytMusicStatus("one"),
        });
        await wait(10);
    });
    assert.equal(statuses.length, 2);
    assert.equal(personal.current, true);
    assert.equal(available(), true);
    assert.match(node.textContent ?? "", /Disconnect/);
    await React.act(async () => late.reject(new Error("offline")));
    await until(() => !personal.current);
    assert.equal(available(), false);
    assert.match(node.textContent ?? "", /Could not check/);
});

test("a malformed OAuth flag cannot fall back to legacy configuration", async (t) => {
    status = async () => ({ ...publicStatus, oauthConfigured: "false" });
    const { node, available } = await mount(t);
    await until(() => available());
    assert.doesNotMatch(node.textContent ?? "", /Connect|Link your Google/);
});

test("a rejected disconnect stays connected and exposes a fixed error", async (t) => {
    status = async () => linked;
    clear = async () => ({ success: false, error: "private-marker" });
    const { node, personal } = await mount(t);
    await until(() => personal.current);
    await press(node, "Disconnect");
    assert.match(node.textContent ?? "", /Failed to disconnect/);
    assert.equal(personal.current, true);
    assert.equal(statuses.length, 1);
    assert.doesNotMatch(node.textContent ?? "", /private-marker/);
});

test("an initiation error cannot expose a provider diagnostic", async (t) => {
    initiate = async () => {
        throw new Error("private-marker");
    };
    const { node, available } = await mount(t);
    await until(() => available());
    await press(node, "Connect");
    assert.doesNotMatch(
        (node.textContent ?? "") + JSON.stringify(diagnostics),
        /private-marker/,
    );
    assert.match(node.textContent ?? "", /Failed to start authentication/);
});

for (const verification_url of [
    "https:google.com/device",
    "https://www.google.com/\ndevice",
    "https://google.com.invalid/device",
    "http://www.google.com/device",
    "https://google.com:8443/device",
    "https://other@accounts.google.com/",
    "google.com/device",
]) {
    test(
        "an unverified device link cannot copy a code or open a window: " +
            verification_url,
        async (t) => {
            initiate = async () => ({ ...device, verification_url });
            const { node, open, clipboard, available } = await mount(t);
            await until(() => available());
            await press(node, "Connect");
            assert.equal(clipboard.mock.callCount(), 0);
            assert.equal(open.mock.callCount(), 0);
            assert.equal(!!node.querySelector("code"), false);
            assert.match(
                node.textContent ?? "",
                /Failed to start authentication/,
            );
        },
    );
}

test("a clipboard operation cannot launch a retired session", async (t) => {
    const late = Promise.withResolvers<void>();
    const { node, open, render, available } = await mount(
        t,
        () => late.promise,
    );
    await until(() => available());
    await press(node, "Connect");
    await until(() => !!node.querySelector("code"));
    account = "two";
    revision++;
    await render();
    await React.act(async () => late.resolve());
    assert.equal(open.mock.callCount(), 0);
    assert.doesNotMatch(node.textContent ?? "", /fixture-user/);
});

for (const [reason, changed] of [
    ["losing account linking", { ...publicStatus, oauthConfigured: false }],
    ["completing a link elsewhere", linked],
] as const) {
    test(
        reason + " during a poll retires clipboard and polling work",
        async (t) => {
            const late = Promise.withResolvers<void>();
            let polls = 0;
            exchange = async () => {
                polls++;
                return { status: "pending" };
            };
            const { node, client, open, available } = await mount(
                t,
                () => late.promise,
            );
            await until(() => available());
            await press(node, "Connect");
            await until(() => !!node.querySelector("code"));
            await React.act(async () => {
                client.setQueryData(queryKeys.ytMusicStatus("one"), changed);
            });
            await until(() => !node.querySelector("code"));
            await React.act(async () => late.resolve());
            assert.equal(open.mock.callCount(), 0);
            await React.act(async () => {
                await wait(1100);
            });
            assert.equal(polls, 0);
            assert.equal(available(), true);
        },
    );
}

test("a superseded successful link refreshes status without taking over the new sign-in", async (t) => {
    const late = Promise.withResolvers<unknown>();
    let polls = 0;
    exchange = async () => {
        if (++polls === 1) return late.promise;
        return { status: "pending" };
    };
    const { node, personal, available } = await mount(t);
    await until(() => available());
    await press(node, "Connect");
    await until(() => polls === 1);
    await press(node, "Cancel");
    await press(node, "Connect");
    await until(() => !!node.querySelector("code"));
    status = async () => linked;
    await React.act(async () => late.resolve({ status: "success" }));
    assert.equal(statuses.length, 2);
    await until(() => personal.current);
    assert.doesNotMatch(
        node.textContent ?? "",
        /connected successfully|fixture-user/,
    );
    assert.match(node.textContent ?? "", /Disconnect/);
    await React.act(async () => {
        await wait(1100);
    });
    assert.equal(polls, 1);
});

test("cancelling a copied code retires feedback before another sign-in", async (t) => {
    let copies = 0;
    const { node, available } = await mount(t, async () => {
        if (++copies > 1) throw new Error("disabled");
    });
    await until(() => available());
    await press(node, "Connect");
    await until(() => !!node.querySelector("code"));
    assert.match(node.textContent ?? "", /on your clipboard/);
    await press(node, "Cancel");
    await press(node, "Connect");
    assert.equal(copies, 2);
    assert.doesNotMatch(node.textContent ?? "", /on your clipboard/);
});

test("a malformed status cannot grant authentication or link access", async (t) => {
    status = async () => ({ ...linked, authenticated: "true" });
    const { node, personal, available } = await mount(t);
    await until(() => node.textContent?.includes("Could not check") === true);
    assert.equal(personal.current, false);
    assert.equal(available(), false);
    assert.doesNotMatch(node.textContent ?? "", /Disconnect|Connect/);
});

test("a delayed disconnect cannot submit twice or clear another listener's status", async (t) => {
    status = async () => linked;
    const late = Promise.withResolvers<unknown>();
    let calls = 0;
    clear = async () => {
        calls++;
        return late.promise;
    };
    const { node, render, personal } = await mount(t);
    await until(() => personal.current);
    const button = Array.from(node.querySelectorAll("button")).find(
        (b) => b.textContent === "Disconnect",
    );
    assert.ok(button);
    await React.act(async () => {
        button.click();
        button.click();
    });
    account = "two";
    revision++;
    await render();
    await until(() => personal.current);
    await React.act(async () => late.resolve({ success: true }));
    assert.equal(calls, 1);
    assert.equal(personal.current, true);
    assert.equal(statuses.length, 2);
});

test("YouTube Music applies each provider delay to all remaining polls", async (t) => {
    const times: number[] = [];
    const { node, available } = await mount(t);
    await until(() => available());
    const start = Date.now();
    t.mock.timers.enable({
        apis: ["Date", "setTimeout", "setInterval"],
        now: start,
    });
    exchange = async () => {
        times.push(Date.now() - start);
        return {
            status: "pending",
            slowDown: times.length === 1 || times.length === 3,
        };
    };
    await press(node, "Connect");
    const advance = async (ms: number) =>
        React.act(async () => {
            t.mock.timers.tick(ms);
        });
    for (const interval of [1_000, 6_000, 6_000, 11_000]) {
        const polls = times.length;
        await advance(interval - 1);
        assert.equal(times.length, polls);
        await advance(1);
        assert.equal(times.length, polls + 1);
    }
    assert.deepEqual(times, [1_000, 7_000, 13_000, 24_000]);
});

test("a terminal poll result cannot echo an error or claim a connection", async (t) => {
    let attempts = 0;
    exchange = async () => {
        attempts++;
        return { status: "error", error: "private-marker" };
    };
    const { node, personal, available } = await mount(t);
    await until(() => available());
    await press(node, "Connect");
    await until(() => attempts > 0);
    assert.equal(personal.current, false);
    assert.doesNotMatch(node.textContent ?? "", /private-marker|fixture-user/);
    assert.match(node.textContent ?? "", /Authentication failed/);
    assert.equal(statuses.length, 1);
});
