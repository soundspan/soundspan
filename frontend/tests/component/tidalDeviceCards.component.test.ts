import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { SystemSettings } from "../../features/settings/types";

GlobalRegistrator.register();
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const link = "link.tidal.com/code";
const device = {
    device_code: "code",
    user_code: "accept",
    interval: 1,
    expires_in: 40,
    verification_uri: link,
    verification_uri_complete: link,
};

const calls: number[] = [];
let session = 0;
let refreshes = 0;
let sharedAccount: boolean | null | undefined = false;
let reply: unknown;
let poll: () => Promise<unknown>;
beforeEach(() => {
    calls.length = 0;
    refreshes = 0;
    sharedAccount = false;
    reply = device;
    poll = async () => ({ status: "pending", slowDown: true });
});

const exchange = () => {
    calls.push(Date.now());
    return poll();
};

mock.module("@/lib/api", {
    exports: {
        api: {
            captureSession: () => {
                const version = session;
                return () => version === session;
            },
            initiateTidalAuth: async () => reply,
            tidalDeviceAuth: async () => reply,
            pollTidalAuth: exchange,
            tidalPollAuth: exchange,
        },
    },
});
mock.module("@/hooks/useTidalStatus", {
    exports: {
        useTidalStatus: () => ({
            status: { enabled: true, available: true, authenticated: false },
            userId: "user",
            isStatusResolved: true,
            available: false,
            sharedAccount,
        }),
        useRefreshTidalStatus: () => () => {
            refreshes++;
        },
    },
});

mock.module("@/hooks/useMusicRequests", {
    exports: {
        useRequestsFeature: () => ({
            enabled: true,
            off: false,
            deniedCooldownDays: 30,
        }),
    },
});

type Flow = "admin" | "listener";

async function card(
    flow: Flow,
    update: (fields: Partial<SystemSettings>) => void,
    enabled = true,
    shared = false,
) {
    if (flow === "admin") {
        const { TidalCard } =
            await import("../../features/settings/components/sections/TidalSection");
        return React.createElement(TidalCard, {
            settings: {
                tidalEnabled: enabled,
                tidalConnected: false,
                tidalQuality: "HIGH",
                tidalCountryCode: "US",
                tidalFileTemplate: "template",
                tidalStreamingUseInstanceAccount: shared,
            } as SystemSettings,
            onTest: async () => ({ success: true }),
            isTesting: false,
            onUpdate: update,
        });
    }
    const { TidalStreamingCard } =
        await import("../../features/settings/components/sections/TidalStreamingSection");
    return React.createElement(TidalStreamingCard, {
        settings: {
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
        },
        onUpdate: () => {},
    });
}

async function mount(
    t: TestContext,
    flow: Flow,
    copy: () => Promise<void> = async () => undefined,
    shared = false,
) {
    const { createRoot } = await import("react-dom/client");
    const updates: Partial<SystemSettings>[] = [];
    const update = (fields: Partial<SystemSettings>) => updates.push(fields);
    const element = await card(flow, update, true, shared);
    const node = document.createElement("div");
    const root = createRoot(node);
    t.after(async () => {
        await React.act(async () => root.unmount());
    });
    const open = t.mock.method(window, "open", () => null);
    t.mock.method(navigator.clipboard, "writeText", copy);
    t.mock.timers.enable({
        apis: ["Date", "setTimeout", "setInterval"],
        now: 0,
    });
    await React.act(async () => root.render(element));
    const label = flow === "admin" ? "Authenticate with TIDAL" : "Connect";
    const start = Array.from(node.querySelectorAll("button")).find(
        (button) => button.textContent === label,
    );
    assert.ok(start);
    await React.act(async () => start.click());
    const advance = async (ms: number) =>
        React.act(async () => {
            t.mock.timers.tick(ms);
        });
    const disable = async () =>
        React.act(async () => root.render(await card(flow, update, false)));
    return { node, updates, advance, open, disable };
}

async function render(t: TestContext, element: React.ReactElement) {
    const { createRoot } = await import("react-dom/client");
    const node = document.createElement("div");
    const root = createRoot(node);
    t.after(async () => {
        await React.act(async () => root.unmount());
    });
    await React.act(async () => root.render(element));
    return node;
}

test("the listener card is hidden while an admin shares the account", async (t) => {
    const visible = await render(t, await card("listener", () => {}));
    assert.match(visible.textContent ?? "", /TIDAL/);
    sharedAccount = true;
    const hidden = await render(t, await card("listener", () => {}));
    assert.equal(hidden.textContent, "");
});

test("the listener card waits for the first status and then stays through a recheck", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const node = document.createElement("div");
    const root = createRoot(node);
    t.after(async () => {
        await React.act(async () => root.unmount());
    });
    const show = async () => {
        const element = await card("listener", () => {});
        await React.act(async () => root.render(element));
        return node.textContent !== "";
    };
    const steps = [
        ["before the first answer", undefined, false],
        ["for a personal link", false, true],
        ["during a recheck", undefined, true],
        ["after a failed recheck", null, true],
        ["once shared", true, false],
        ["during a recheck while shared", undefined, false],
        ["after a failed recheck while shared", null, false],
        ["when sharing ends", false, true],
    ] as const;
    for (const [step, mode, visible] of steps) {
        sharedAccount = mode;
        assert.equal(await show(), visible, step);
    }
});

test("the listener card reports a failed first check", async (t) => {
    sharedAccount = null;
    const node = await render(t, await card("listener", () => {}));
    assert.match(node.textContent ?? "", /TIDAL/);
});

async function sharingToggle(
    t: TestContext,
    settings: Partial<SystemSettings>,
) {
    const { TidalCard } =
        await import("../../features/settings/components/sections/TidalSection");
    const updates: Partial<SystemSettings>[] = [];
    const node = await render(
        t,
        React.createElement(TidalCard, {
            settings: { tidalEnabled: true, ...settings } as SystemSettings,
            onTest: async () => ({ success: true }),
            isTesting: false,
            onUpdate: (fields) => updates.push(fields),
        }),
    );
    const input = node.querySelector<HTMLInputElement>(
        "#tidal-share-streaming",
    );
    assert.ok(input);
    return { node, input, updates };
}

test("an admin shares a connected account after reading what it affects", async (t) => {
    const { node, input, updates } = await sharingToggle(t, {
        tidalConnected: true,
    });
    assert.equal(input.checked, false);
    assert.equal(input.disabled, false);
    const help = node.querySelector<HTMLButtonElement>(
        'button[aria-label="More info"]',
    );
    assert.ok(help);
    await React.act(async () => help.click());
    assert.match(node.textContent ?? "", /mixes and recommendations/);
    assert.match(node.textContent ?? "", /history/);
    await React.act(async () => input.click());
    assert.deepEqual(updates, [{ tidalStreamingUseInstanceAccount: true }]);
});

test("sharing needs a connected account but can always be turned off", async (t) => {
    const missing = await sharingToggle(t, { tidalConnected: false });
    assert.equal(missing.input.disabled, true);
    const lost = await sharingToggle(t, {
        tidalConnected: false,
        tidalStreamingUseInstanceAccount: true,
    });
    assert.equal(lost.input.disabled, false);
    await React.act(async () => lost.input.click());
    assert.deepEqual(lost.updates, [
        { tidalStreamingUseInstanceAccount: false },
    ]);
});

for (const flow of ["listener", "admin"] as const) {
    test(
        flow + " respects slowdown and stops after a rejected device code",
        async (t) => {
            const { node, updates, advance, open } = await mount(t, flow);
            assert.equal(open.mock.calls[0]?.arguments[0], "https://" + link);
            await advance(1_000);
            poll = async () => ({
                status: "error",
                success: false,
                error: "private-marker",
            });
            await advance(5_999);
            assert.deepEqual(calls, [1_000]);
            await advance(1);
            await advance(15_000);
            assert.deepEqual(calls, [1_000, 7_000]);
            assert.match(
                node.querySelector('[role="alert"]')?.textContent ?? "",
                /Authentication failed/,
            );
            assert.doesNotMatch(
                node.textContent ?? "",
                /private-marker|approve/,
            );
            assert.deepEqual(updates, []);
        },
    );
    for (const value of [
        "http://tidal.com",
        "https://example.test",
        "https://user@link.tidal.com",
        "https://tidal.com:456",
    ]) {
        test(
            flow + " rejects a device link outside the TIDAL policy " + value,
            async (t) => {
                reply = { ...device, verification_uri_complete: value };
                const { node, advance, open } = await mount(t, flow);
                await advance(2_000);
                assert.equal(open.mock.callCount(), 0);
                assert.deepEqual(calls, []);
                assert.match(
                    node.textContent ?? "",
                    /Failed to start TIDAL auth/,
                );
            },
        );
    }
}

for (const end of ["rejection", "expiry"]) {
    test(
        "a late clipboard write cannot reopen a link after " + end,
        async (t) => {
            const pending = Promise.withResolvers<void>();
            if (end === "rejection") poll = async () => ({ status: "error" });
            else reply = { ...device, expires_in: 1 };
            const { node, advance, open } = await mount(
                t,
                "listener",
                () => pending.promise,
            );
            await advance(1_000);
            assert.ok(node.querySelector('[role="alert"]'));
            assert.equal(open.mock.callCount(), 0);
            await React.act(async () => pending.resolve());
            assert.equal(open.mock.callCount(), 0);
        },
    );
}

for (const phase of ["waiting", "in flight"]) {
    test(
        "disabling downloads retires the " + phase + " admin poll",
        async (t) => {
            const pending = Promise.withResolvers<unknown>();
            poll = () => pending.promise;
            const { node, advance, updates, disable } = await mount(t, "admin");
            if (phase === "in flight") await advance(1_000);
            await disable();
            await advance(1_000);
            await React.act(async () =>
                pending.resolve({
                    success: true,
                    user_id: "42",
                    country_code: "US",
                }),
            );
            assert.equal(calls.length, phase === "waiting" ? 0 : 1);
            assert.deepEqual(updates, []);
            assert.doesNotMatch(node.textContent ?? "", /Authenticated as/);
        },
    );
}

for (const shared of [true, false]) {
    test(`a new admin sign-in drops cached TIDAL pages only while shared (${shared})`, async (t) => {
        poll = async () => ({
            success: true,
            user_id: "42",
            country_code: "US",
        });
        const { advance } = await mount(t, "admin", undefined, shared);
        await advance(1_000);
        assert.equal(refreshes, shared ? 1 : 0);
    });
}

test("an invalid admin confirmation cannot update download credentials", async (t) => {
    poll = async () => ({ success: true, username: "private-marker" });
    const { node, updates, advance } = await mount(t, "admin");
    await advance(1_000);
    assert.deepEqual(updates, []);
    assert.match(node.textContent ?? "", /Authentication failed/);
    assert.doesNotMatch(node.textContent ?? "", /private-marker/);
});

test("admin approval updates only the connection summary and ends polling", async (t) => {
    poll = async () => ({
        success: true,
        user_id: "42",
        username: "listener",
        country_code: "US",
        extra: "private-marker",
    });
    const { node, updates, advance } = await mount(t, "admin");
    await advance(1_000);
    await advance(5_000);
    assert.deepEqual(calls, [1_000]);
    assert.deepEqual(updates, [
        {
            tidalEnabled: true,
            tidalConnected: true,
            tidalUserId: "42",
            tidalCountryCode: "US",
        },
    ]);
    assert.match(node.textContent ?? "", /Authenticated as listener/);
    assert.doesNotMatch(node.textContent ?? "", /private-marker/);
});

test("admin file naming details render outside paragraph text", async (t) => {
    const { node } = await mount(t, "admin");
    const details = node.querySelector("details");
    assert.ok(details?.querySelector("summary"));
    assert.equal(Boolean(details?.closest("p")), false);
});

for (const flow of ["admin", "listener"] as const) {
    test(
        flow + " stops before sending a retired code as another web user",
        async (t) => {
            const { advance, updates } = await mount(t, flow);
            session++;
            await advance(1_000);
            assert.deepEqual(calls, []);
            assert.deepEqual(updates, []);
        },
    );
}

test("admin rejects an unsafe device interval before opening the sign-in link", async (t) => {
    reply = { ...device, interval: 2_147_484 };
    const { node, open } = await mount(t, "admin");
    assert.equal(open.mock.callCount(), 0);
    assert.match(node.textContent ?? "", /Failed to start TIDAL auth/);
});

test("admin download preferences have programmatic labels and retain their values", async (t) => {
    const { node, updates } = await mount(t, "admin");
    const labels = Array.from(node.querySelectorAll("label"));
    for (const name of [
        "Download Quality",
        "Country Code",
        "File Naming Template",
    ]) {
        const field = labels.find((label) => label.textContent === name);
        assert.ok(field?.htmlFor);
        assert.ok(node.querySelector("#" + field.htmlFor));
    }
    const quality = node.querySelector("select");
    assert.equal(quality?.value, "HIGH");
    assert.deepEqual(
        Array.from(quality?.options ?? [], (item) => item.value),
        ["LOW", "HIGH", "LOSSLESS", "HI_RES_LOSSLESS"],
    );
    assert.ok(quality);
    await React.act(async () => {
        quality.value = "LOSSLESS";
        quality.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.deepEqual(updates, [{ tidalQuality: "LOSSLESS" }]);
});

test("admin results from a retired login cannot update settings", async (t) => {
    const pending = Promise.withResolvers<unknown>();
    poll = () => pending.promise;
    const { node, updates, advance } = await mount(t, "admin");
    await advance(1_000);
    session++;
    await React.act(async () =>
        pending.resolve({
            success: true,
            user_id: "42",
            username: "previous",
            country_code: "US",
        }),
    );
    await advance(5_000);
    assert.equal(calls.length, 1);
    assert.deepEqual(updates, []);
    assert.doesNotMatch(node.textContent ?? "", /previous/);
});
