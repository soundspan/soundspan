import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithSettings } from "../../lib/api/settings";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithSettings(ApiClientCore) {}

const preferences = {
    playbackQuality: "original",
    loudnessMode: "album",
    shareOnlinePresence: false,
    shareListeningStatus: false,
    wifiOnly: true,
    offlineEnabled: false,
    maxCacheSizeMb: 0,
    showYtMusicExplore: false,
    showTidalExplore: true,
    ytMusicQuality: "MEDIUM",
    tidalStreamingQuality: "LOSSLESS",
    displayName: null,
} as const;
const settings = { ...preferences, userId: "listener" };
const legacy = {
    ...settings,
    hasProfilePicture: true,
    ytMusicOAuthJson: "private-one",
    tidalOAuthJson: "private-two",
    futureField: "unrelated",
};

test("only listener settings cross the browser boundary with an older API", async (t) => {
    const client = new Client("http://soundspan.test");
    const bodies: unknown[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (_input: unknown, init?: RequestInit) => {
            if (typeof init?.body === "string")
                bodies.push(JSON.parse(init.body));
            return Response.json(legacy);
        },
    );
    assert.deepEqual(await client.getSettings(), {
        ...settings,
        hasProfilePicture: true,
    });
    assert.deepEqual(await client.updateSettings(legacy), {
        ...settings,
        hasProfilePicture: true,
    });
    await client.updateSettings({ maxCacheSizeMb: 0 });
    assert.deepEqual(bodies, [preferences, { maxCacheSizeMb: 0 }]);
});

test("settings writes drop credentials and read-only fields independently of the server response", async (t) => {
    const client = new Client("http://soundspan.test");
    let submitted: unknown;
    t.mock.method(
        globalThis,
        "fetch",
        async (_input: unknown, init?: RequestInit) => {
            if (typeof init?.body === "string")
                submitted = JSON.parse(init.body);
            return Response.json(settings);
        },
    );
    await client.updateSettings(legacy);
    assert.deepEqual(submitted, preferences);
});

test("the previous settings shape keeps non-default values when loudness is absent", async (t) => {
    const client = new Client("http://soundspan.test");
    const values = {
        ...legacy,
        playbackQuality: "low",
        shareOnlinePresence: true,
        displayName: "Existing listener",
        loudnessMode: undefined,
    };
    t.mock.method(globalThis, "fetch", async () => Response.json(values));
    const result = await client.getSettings();
    assert.equal(result.loudnessMode, "auto");
    assert.equal(result.playbackQuality, "low");
    assert.equal(result.shareOnlinePresence, true);
    assert.equal(result.displayName, "Existing listener");
    assert.equal(result.showYtMusicExplore, false);
});

test("older settings without Explore flags respect both database defaults", async (t) => {
    const client = new Client("http://soundspan.test");
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            ...settings,
            showTidalExplore: undefined,
            showYtMusicExplore: undefined,
        }),
    );
    assert.deepEqual(await client.getSettings(), {
        ...settings,
        showYtMusicExplore: true,
    });
});

test("invalid listener rows fail without retaining or echoing a response", async (t) => {
    const client = new Client("http://soundspan.test");
    let next: unknown;
    t.mock.method(globalThis, "fetch", async () => Response.json(next));
    for (const bad of [
        [],
        {},
        null,
        { ...legacy, userId: "" },
        { ...legacy, loudnessMode: null },
        { ...legacy, playbackQuality: "unknown" },
        { ...legacy, offlineEnabled: 0 },
        { ...legacy, showTidalExplore: "false" },
        { ...legacy, hasProfilePicture: 1 },
        { ...legacy, displayName: {} },
        { ...legacy, maxCacheSizeMb: -1 },
        { ...legacy, tidalStreamingQuality: "?!" },
    ]) {
        next = bad;
        await assert.rejects(client.getSettings(), {
            message: "Invalid listener settings",
        });
        await assert.rejects(client.updateSettings({ wifiOnly: false }), {
            message: "Invalid listener settings",
        });
    }
});
