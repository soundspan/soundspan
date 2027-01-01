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
const sentCacheSizes: unknown[] = [];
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
    lidarrEnabled: false,
    lidarrUrl: "http://lidarr",
    lidarrApiKey: "lidarr-key",
    soulseekUsername: "listener",
    soulseekPassword: "slsk-password",
    ytMusicEnabled: false,
    ytMusicClientId: "client",
    ytMusicClientSecret: "client-secret",
    tidalConnected: true,
    downloadSource: "soulseek",
    primaryFailureFallback: "tidal",
    libraryDeletionEnabled: false,
    fanartApiKey: null,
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
            updateSettings: ({
                maxCacheSizeMb,
            }: {
                maxCacheSizeMb: number;
            }) => {
                sentCacheSizes.push(maxCacheSizeMb);
                return saveCache();
            },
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
        form: () => form,
        save: async () => {
            let failed = false;
            await React.act(async () => {
                assert.ok(form.systemSettings);
                await form.saveSystemSettings().catch(() => (failed = true));
            });
            return !failed;
        },
    };
}

const sharing = "tidalStreamingUseInstanceAccount";
const lastSent = () => Reflect.get(sent[sent.length - 1], sharing);
beforeEach(() => {
    sent.length = 0;
    sentCacheSizes.length = 0;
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

/** The server stores the settings, but its answer does not arrive. */
const loseAnswer = async () => {
    loaded = { ...loaded, ...sent[sent.length - 1] };
    throw new Error("timeout");
};

test("an admin can turn sharing off after the request fails", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = loseAnswer;
    await edit({ [sharing]: true });
    assert.equal(await save(), false);
    assert.equal(lastSent(), true);

    saveSystem = async () => ({});
    await edit({ [sharing]: false });
    assert.equal(await save(), true);
    assert.equal(lastSent(), false);
    assert.ok(refresh.mock.callCount() > 0);
});

test("a key typed for a failed save does not replace the .env file after the admin empties it", async (t) => {
    loaded = { lidarrApiKey: null };
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw new Error("offline");
    };
    await edit({ lidarrApiKey: "new", showVersion: true });
    assert.equal(await save(), false);

    saveSystem = async () => ({});
    await edit({ lidarrApiKey: "" });
    assert.equal(await save(), true);
    assert.deepEqual(sent[1], { showVersion: true });
});

test("a retry keeps what another admin changed in the meantime", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw new Error("offline");
    };
    await edit({ showVersion: true });
    assert.equal(await save(), false);

    loaded = { libraryDeletionEnabled: true };
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sent[1], { showVersion: true });
});

test("a retry does not send the key of another admin to the edited server", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw new Error("offline");
    };
    await edit({ lidarrUrl: "http://other" });
    assert.equal(await save(), false);

    loaded = { lidarrUrl: "http://third", lidarrApiKey: "third-key" };
    // A refused retry must not lose the pair either.
    saveSystem = async () => {
        throw Object.assign(new Error("Invalid settings"), { status: 400 });
    };
    assert.equal(await save(), false);
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    const pair = { lidarrUrl: "http://other", lidarrApiKey: "lidarr-key" };
    assert.deepEqual(sent, [pair, pair, pair]);
});

test("a server restored after a failed save keeps the key of this page", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw new Error("offline");
    };
    await edit({ lidarrUrl: "http://other" });
    assert.equal(await save(), false);

    await edit({ lidarrUrl: "http://lidarr" });
    loaded = { lidarrUrl: "http://third", lidarrApiKey: "third-key" };
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sent[1], {
        lidarrUrl: "http://lidarr",
        lidarrApiKey: "lidarr-key",
    });
});

test("a retry without a key on the page does not send the key of another admin", async (t) => {
    loaded = { lidarrApiKey: null };
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw new Error("offline");
    };
    await edit({ lidarrUrl: "http://other" });
    assert.equal(await save(), false);

    loaded = { lidarrApiKey: "third-key" };
    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sent, [
        { lidarrUrl: "http://other" },
        { lidarrUrl: "http://other" },
    ]);
});

test("a setting switched back while its retry runs is sent by the next save", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = loseAnswer;
    await edit({ libraryDeletionEnabled: true });
    assert.equal(await save(), false);

    await edit({ libraryDeletionEnabled: false });
    const pending = Promise.withResolvers<void>();
    saveSystem = () => pending.promise;
    const retry = save();
    await edit({ libraryDeletionEnabled: true });
    pending.resolve();
    assert.equal(await retry, true);
    assert.deepEqual(sent[1], { libraryDeletionEnabled: false });

    saveSystem = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sent[2], { libraryDeletionEnabled: true });
});

test("a setting restored after a failed request for another one is not sent", async (t) => {
    loaded = { libraryDeletionEnabled: true };
    const { edit, save } = await mount(t);
    saveCache = async () => {
        throw new Error("timeout");
    };
    await edit({ maxCacheSizeMb: 2 });
    assert.equal(await save(), false);

    await edit({ libraryDeletionEnabled: false });
    await edit({ libraryDeletionEnabled: true });
    loaded = { libraryDeletionEnabled: false };
    saveCache = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sentCacheSizes, [2, 2]);
    assert.deepEqual(sent, []);
});

test("a TIDAL sign-in alone leaves nothing to save", async (t) => {
    loaded = { tidalConnected: false, tidalCountryCode: "US" };
    const { edit, form, save } = await mount(t);
    await edit({
        tidalEnabled: true,
        tidalConnected: true,
        tidalUserId: "42",
        tidalCountryCode: "US",
    });
    assert.equal(await save(), true);
    assert.deepEqual(sent, [{}]);
    assert.equal(form().systemSettings?.tidalConnected, true);
});

test("another country than the one of a new TIDAL sign-in is sent", async (t) => {
    loaded = { tidalCountryCode: "US" };
    const { edit, save } = await mount(t);
    await edit({
        tidalEnabled: true,
        tidalConnected: true,
        tidalUserId: "42",
        tidalCountryCode: "DE",
    });
    await edit({ tidalCountryCode: "US" });
    assert.equal(await save(), true);
    assert.deepEqual(sent[0], { tidalCountryCode: "US" });
});

test("a setting that the server refused is not sent after the admin restores it", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw Object.assign(new Error("Invalid settings"), { status: 400 });
    };
    await edit({ lidarrUrl: "wrong", showVersion: true });
    assert.equal(await save(), false);

    saveSystem = async () => ({});
    await edit({ lidarrUrl: "http://lidarr" });
    assert.equal(await save(), true);
    assert.deepEqual(sent[1], { showVersion: true });
});

test("the cache size of this user is sent only after an edit, and before the server settings", async (t) => {
    const { edit, save } = await mount(t);
    await edit({ showVersion: true });
    assert.equal(await save(), true);
    assert.deepEqual(sentCacheSizes, []);

    await edit({ maxCacheSizeMb: 2 });
    assert.equal(await save(), true);
    assert.deepEqual(sentCacheSizes, [2]);
    assert.equal(sent.length, 1);

    saveCache = async () => {
        throw new Error("timeout");
    };
    await edit({ maxCacheSizeMb: 3, tidalEnabled: false });
    assert.equal(await save(), false);
    assert.equal(sent.length, 1);

    saveCache = async () => ({});
    assert.equal(await save(), true);
    assert.deepEqual(sentCacheSizes, [2, 3, 3]);
    assert.deepEqual(sent[1], { tidalEnabled: false });
});

test("a cache size restored after the server settings were refused is sent", async (t) => {
    const { edit, save } = await mount(t);
    saveSystem = async () => {
        throw Object.assign(new Error("Invalid settings"), { status: 400 });
    };
    await edit({ maxCacheSizeMb: 2, lidarrUrl: "wrong" });
    assert.equal(await save(), false);

    saveSystem = async () => ({});
    await edit({ maxCacheSizeMb: 1, lidarrUrl: "http://other" });
    assert.equal(await save(), true);
    assert.deepEqual(sentCacheSizes, [2, 1]);
});

test("a cache size that a retry stored is not sent again", async (t) => {
    const { edit, save } = await mount(t);
    saveCache = async () => {
        throw new Error("timeout");
    };
    await edit({ maxCacheSizeMb: 2, lidarrUrl: "wrong" });
    assert.equal(await save(), false);

    saveCache = async () => ({});
    saveSystem = async () => {
        throw Object.assign(new Error("Invalid settings"), { status: 400 });
    };
    assert.equal(await save(), false);

    saveSystem = async () => ({});
    await edit({ lidarrUrl: "http://other" });
    assert.equal(await save(), true);
    assert.deepEqual(sentCacheSizes, [2, 2]);
});

for (const [name, edited, expected] of [
    ["a switch alone", { lidarrEnabled: true }, { lidarrEnabled: true }],
    [
        "a setting that the page does not know",
        { futureSetting: 2 },
        { futureSetting: 2 },
    ],
    [
        "the Lidarr server with its key",
        { lidarrUrl: "http://other" },
        { lidarrUrl: "http://other", lidarrApiKey: "lidarr-key" },
    ],
    [
        "the Soulseek name with its password",
        { soulseekUsername: "other" },
        { soulseekUsername: "other", soulseekPassword: "slsk-password" },
    ],
    [
        "the YouTube Music client with its secret",
        { ytMusicClientId: "other" },
        { ytMusicClientId: "other", ytMusicClientSecret: "client-secret" },
    ],
    [
        "the download source with its fallback",
        { downloadSource: "tidal" },
        { downloadSource: "tidal", primaryFailureFallback: "tidal" },
    ],
] as const) {
    test(`a save sends ${name} and nothing else`, async (t) => {
        loaded = { ["futureSetting" as keyof SystemSettings]: 1 };
        const { edit, save } = await mount(t);
        await edit(edited as Partial<SystemSettings>);
        assert.equal(await save(), true);
        assert.deepEqual(sent, [expected]);
    });
}

test("a save without an edit sends no setting", async (t) => {
    const { edit, save } = await mount(t);
    assert.equal(await save(), true);
    await edit({ libraryDeletionEnabled: true, fanartApiKey: "x" });
    await edit({ libraryDeletionEnabled: false, fanartApiKey: "" });
    assert.equal(await save(), true);
    assert.deepEqual(sent, [{}, {}]);
});

test("without a stored Lidarr key, a save sends only the edited server", async (t) => {
    loaded = { lidarrApiKey: null };
    const { edit, save } = await mount(t);
    await edit({ lidarrUrl: "http://other" });
    assert.equal(await save(), true);
    assert.deepEqual(sent, [{ lidarrUrl: "http://other" }]);
});

test("the only usable download service becomes the source with the edit that causes it", async (t) => {
    loaded = { soulseekPassword: null, tidalEnabled: false };
    const { edit, form, save } = await mount(t);
    await edit({ showVersion: true });
    assert.equal(await save(), true);
    assert.deepEqual(sent[0], { showVersion: true });

    await edit({ tidalEnabled: true });
    assert.equal(form().systemSettings?.downloadSource, "tidal");
    await edit({ tidalEnabled: false });
    assert.equal(form().systemSettings?.downloadSource, "soulseek");

    await edit({ tidalEnabled: true });
    assert.equal(await save(), true);
    assert.deepEqual(sent[1], {
        tidalEnabled: true,
        downloadSource: "tidal",
        primaryFailureFallback: "none",
    });
    assert.equal(form().systemSettings?.downloadSource, "tidal");
    assert.equal(await save(), true);
    assert.deepEqual(sent[2], {});
});

test("the page knows whether a save turns Audiobookshelf off", async (t) => {
    loaded = { audiobookshelfEnabled: true };
    const { edit, form, save } = await mount(t);
    assert.equal(form().turnsAudiobookshelfOff(), false);
    await edit({ audiobookshelfEnabled: false });
    assert.equal(form().turnsAudiobookshelfOff(), true);
    assert.equal(await save(), true);
    assert.equal(form().turnsAudiobookshelfOff(), false);

    saveSystem = loseAnswer;
    await edit({ audiobookshelfEnabled: true });
    assert.equal(await save(), false);
    await edit({ audiobookshelfEnabled: false });
    assert.equal(form().turnsAudiobookshelfOff(), true);
});
