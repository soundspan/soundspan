import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React from "react";
import type { useSystemSettings } from "../../features/settings/hooks/useSystemSettings";
import type { SystemSettings } from "../../features/settings/types";

GlobalRegistrator.register({ url: "http://localhost/admin" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const user = { id: "admin", role: "admin" };
const refresh = mock.fn();
const refreshYouTube = mock.fn();
const forgetCatalogs = mock.fn();
const sent: object[] = [];
let saveSystem: () => Promise<unknown>;
let saveCache: () => Promise<unknown>;
let loaded: Partial<Record<keyof SystemSettings, unknown>>;
const saved = {
    tidalEnabled: true,
    tidalStreamingUseInstanceAccount: false,
    audiobookshelfEnabled: false,
    audiobookshelfUrl: "http://abs",
    audiobookshelfApiKey: "first-key",
    audiobookshelfProgressUserId: "first",
    showVersion: false,
};
mock.module("@/lib/auth-context", {
    exports: { useAuth: () => ({ isAuthenticated: true, user }) },
});
mock.module("@/lib/logger", {
    exports: { createFrontendLogger: () => ({ error: () => {} }) },
});
mock.module("@/hooks/useTidalStatus", {
    exports: { useRefreshTidalStatus: () => refresh },
});
mock.module("@/hooks/useProviderStatus", {
    exports: {
        useForgetCatalogResults: () => forgetCatalogs,
        useRefreshProviderStatus: () => refreshYouTube,
    },
});
mock.module("@/lib/api", {
    exports: {
        api: {
            getSystemSettings: async () => ({ ...saved, ...loaded }),
            getSettings: async () => ({ maxCacheSizeMb: 1 }),
            updateSystemSettings: (settings: object) => {
                sent.push(settings);
                return saveSystem();
            },
            updateSettings: () => saveCache(),
        },
    },
});

type Form = ReturnType<typeof useSystemSettings>;

async function mount(t: TestContext) {
    const { createRoot } = await import("react-dom/client");
    const { useSystemSettings } =
        await import("../../features/settings/hooks/useSystemSettings");
    let form!: Form;
    function Probe() {
        const current = useSystemSettings();
        React.useEffect(() => {
            form = current;
        });
        return null;
    }
    const root = createRoot(document.createElement("div"));
    t.after(() => React.act(async () => root.unmount()));
    await React.act(async () => root.render(React.createElement(Probe)));
    return {
        edit: (changes: Partial<SystemSettings>) =>
            React.act(async () => form.updateSystemSettings(changes)),
        save: async () => {
            let failed = false;
            await React.act(async () => {
                assert.ok(form.systemSettings);
                await form
                    .saveSystemSettings(form.systemSettings)
                    .catch(() => (failed = true));
            });
            return !failed;
        },
    };
}

const sharing = "tidalStreamingUseInstanceAccount";
const lastSent = () => Reflect.get(sent[sent.length - 1], sharing);
beforeEach(() => {
    sent.length = 0;
    loaded = {};
    refresh.mock.resetCalls();
    refreshYouTube.mock.resetCalls();
    forgetCatalogs.mock.resetCalls();
    saveSystem = async () => ({});
    saveCache = async () => ({});
});

test("a save leaves the sharing mode out unless this admin edited it", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ showVersion: true });
    assert.equal(await save(), true);
    assert.equal(sharing in sent[0], false);
    assert.equal(refresh.mock.callCount(), 0);

    await edit({ [sharing]: true });
    assert.equal(await save(), true);
    assert.equal(lastSent(), true);
    assert.equal(refresh.mock.callCount(), 1);

    await edit({ showVersion: false });
    assert.equal(await save(), true);
    assert.equal(sharing in sent[2], false);
});

test("a save sends the Audiobookshelf server, key and user together or not at all", async (t) => {
    const { edit, save } = await mount(t);
    const account = () =>
        ["Url", "ApiKey", "ProgressUserId"].map((name) =>
            Reflect.get(sent[sent.length - 1], `audiobookshelf${name}`),
        );
    await edit({ showVersion: true });
    assert.equal(await save(), true);
    assert.deepEqual(account(), [undefined, undefined, undefined]);

    await edit({ audiobookshelfApiKey: "second-key" });
    assert.equal(await save(), true);
    assert.deepEqual(account(), ["http://abs", "second-key", "first"]);

    await edit({ audiobookshelfProgressUserId: "second" });
    assert.equal(await save(), true);
    assert.deepEqual(account(), ["http://abs", "second-key", "second"]);

    await edit({ audiobookshelfUrl: "http://other" });
    assert.equal(await save(), true);
    assert.deepEqual(account(), ["http://other", "second-key", "second"]);
});

test("a save leaves the Audiobookshelf user out unless this admin edited it", async (t) => {
    const progressUser = "audiobookshelfProgressUserId";
    const { edit, save } = await mount(t);
    await edit({ showVersion: true });
    assert.equal(await save(), true);
    assert.equal(progressUser in sent[0], false);

    saveSystem = async () => {
        throw new Error("timeout");
    };
    await edit({ [progressUser]: null });
    assert.equal(await save(), false);
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.equal(Reflect.get(sent[2], progressUser), null);
    assert.equal(sharing in sent[2], false);

    assert.equal(await save(), true);
    assert.equal(progressUser in sent[3], false);
});

const sentAudiobookshelf = () =>
    Object.fromEntries(
        Object.entries(sent[sent.length - 1]).filter(([name]) =>
            name.startsWith("audiobookshelf"),
        ),
    );

test("a save leaves the Audiobookshelf switch out unless this admin edited it", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ showVersion: true });
    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), {});

    await edit({ audiobookshelfApiKey: "second-key" });
    assert.equal(await save(), true);
    assert.equal("audiobookshelfEnabled" in sentAudiobookshelf(), false);
});

test("a switched Audiobookshelf is sent without the server, key and user", async (t) => {
    loaded = { audiobookshelfEnabled: true };
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw new Error("timeout");
    };
    await edit({ audiobookshelfEnabled: false });
    assert.equal(await save(), false);
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), { audiobookshelfEnabled: false });

    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), {});

    await edit({ audiobookshelfEnabled: true });
    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), { audiobookshelfEnabled: true });
});

test("without a stored Audiobookshelf key, a save sends only what this admin edited", async (t) => {
    loaded = { audiobookshelfApiKey: null };
    const { edit, save } = await mount(t);
    await edit({ audiobookshelfProgressUserId: "second" });
    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), {
        audiobookshelfProgressUserId: "second",
    });

    await edit({ audiobookshelfUrl: "http://other" });
    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), {
        audiobookshelfUrl: "http://other",
    });
});

test("an Audiobookshelf key that this admin emptied is sent", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ audiobookshelfApiKey: "" });
    assert.equal(await save(), true);
    assert.deepEqual(sentAudiobookshelf(), { audiobookshelfApiKey: "" });
});

test("another TIDAL country drops what the browser knows about TIDAL", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ tidalCountryCode: "DE" });
    await save();
    assert.equal(refresh.mock.callCount(), 1);
});

test("switching YouTube Music drops what the browser knows about it", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ showVersion: true });
    await save();
    assert.equal(refreshYouTube.mock.callCount(), 0);

    await edit({ ytMusicEnabled: true });
    await save();
    assert.equal(refreshYouTube.mock.callCount(), 1);
});

test("a new Last.fm key drops the catalog results of the browser", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ showVersion: true });
    await save();
    assert.equal(forgetCatalogs.mock.callCount(), 0);

    await edit({ lastfmApiKey: "changed" });
    await save();
    assert.equal(forgetCatalogs.mock.callCount(), 1);
});

test("an edit made while a save runs is sent by the next save", async (t) => {
    const { edit, save } = await mount(t);
    const pending = Promise.withResolvers<void>();
    saveSystem = () => pending.promise;
    await edit({ [sharing]: true });
    const first = save();
    await edit({ [sharing]: false });
    pending.resolve();
    assert.equal(await first, true);
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.equal(lastSent(), false);
});

for (const request of ["system", "cache"]) {
    test(`an admin can turn sharing off after the ${request} request fails`, async (t) => {
        const { edit, save } = await mount(t);
        const lost = async () => {
            throw new Error("timeout");
        };
        if (request === "system") saveSystem = lost;
        else saveCache = lost;
        await edit({ [sharing]: true });
        assert.equal(await save(), false);
        assert.equal(lastSent(), true);

        saveSystem = saveCache = async () => ({});
        await edit({ [sharing]: false });
        assert.equal(await save(), true);
        assert.equal(lastSent(), false);
        assert.ok(refresh.mock.callCount() > 0);
    });
}
