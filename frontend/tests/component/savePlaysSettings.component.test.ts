import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { SystemSettings } from "../../features/settings/types";

GlobalRegistrator.register({ url: "http://localhost/admin" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

let requestsOff = false;
beforeEach(() => {
    requestsOff = false;
});

mock.module("@/hooks/useMusicRequests", {
    exports: {
        useRequestsFeature: () => ({
            enabled: !requestsOff,
            off: requestsOff,
            deniedCooldownDays: 30,
        }),
    },
});
mock.module("@/hooks/useProviderStatus", {
    exports: {
        useProviderStatus: () => ({}),
        useRefreshProviderStatus: () => () => undefined,
    },
});

type Section = "tidal" | "youtube";

const SETTINGS = {
    tidalEnabled: true,
    tidalConnected: true,
    tidalUserId: "1",
    tidalQuality: "LOSSLESS",
    tidalCountryCode: "US",
    tidalFileTemplate: "template",
    saveTidalPlays: false,
    upgradeYoutubeSongs: true,
    ytMusicEnabled: true,
    saveYoutubePlays: false,
} as SystemSettings;

async function mount(
    t: TestContext,
    section: Section,
    overrides: Partial<SystemSettings> = {},
) {
    const { createRoot } = await import("react-dom/client");
    const updates: Partial<SystemSettings>[] = [];
    const props = {
        settings: { ...SETTINGS, ...overrides },
        onUpdate: (fields: Partial<SystemSettings>) => {
            updates.push(fields);
        },
    };
    const { TidalCard } =
        await import("../../features/settings/components/sections/TidalSection");
    const { YouTubeMusicAdminSection } =
        await import("../../features/settings/components/sections/YouTubeMusicSection");
    const element =
        section === "tidal"
            ? React.createElement(TidalCard, {
                  ...props,
                  onTest: async () => ({ success: true }),
                  isTesting: false,
              })
            : React.createElement(YouTubeMusicAdminSection, props);
    const node = document.createElement("div");
    const root = createRoot(node);
    t.after(async () => {
        await React.act(async () => root.unmount());
    });
    await React.act(async () => root.render(element));
    const toggle = (id: string) =>
        node.querySelector<HTMLInputElement>(`#${id}`);
    const click = async (id: string) =>
        React.act(async () => toggle(id)?.click());
    return { node, updates, toggle, click };
}

test("each provider saves its own play toggle", async (t) => {
    const tidal = await mount(t, "tidal");
    await tidal.click("tidal-save-plays");
    assert.deepEqual(tidal.updates, [{ saveTidalPlays: true }]);

    const youtube = await mount(t, "youtube");
    await youtube.click("youtube-save-plays");
    assert.deepEqual(youtube.updates, [{ saveYoutubePlays: true }]);
});

test("the YouTube upgrade appears with TIDAL saving and starts on", async (t) => {
    const off = await mount(t, "tidal");
    assert.equal(off.toggle("tidal-upgrade-youtube") === null, true);

    const on = await mount(t, "tidal", { saveTidalPlays: true });
    assert.equal(on.toggle("tidal-upgrade-youtube")?.checked, true);
    await on.click("tidal-upgrade-youtube");
    assert.deepEqual(on.updates, [{ upgradeYoutubeSongs: false }]);
});

test("the upgrade says that it needs a lossless quality", async (t) => {
    const view = await mount(t, "tidal", {
        saveTidalPlays: true,
        tidalQuality: "HIGH",
    });
    assert.match(
        view.node.textContent ?? "",
        /Needs a lossless Download Quality/,
    );
});

test("the toggles are unavailable while music requests are off", async (t) => {
    requestsOff = true;
    const view = await mount(t, "youtube", { saveYoutubePlays: true });
    const toggle = view.toggle("youtube-save-plays");
    assert.equal(toggle?.disabled, true);
    assert.equal(toggle?.checked, false);
    assert.match(
        view.node.textContent ?? "",
        /while music requests are turned off/,
    );
    await view.click("youtube-save-plays");
    assert.deepEqual(view.updates, []);

    const tidal = await mount(t, "tidal", { saveTidalPlays: true });
    assert.equal(tidal.toggle("tidal-save-plays")?.checked, false);
    assert.equal(tidal.toggle("tidal-upgrade-youtube") === null, true);
});
