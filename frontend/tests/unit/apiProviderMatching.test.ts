import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithTidal } from "../../lib/api/tidal";
import { WithYtMusic } from "../../lib/api/ytmusic";
import { WithLibrary } from "../../lib/api/library";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithYtMusic(WithTidal(WithLibrary(ApiClientCore))) {}
const song = { artist: "Artist", title: "Title" };

test("cancelled status, mapping and provider requests never reach the network", async (t) => {
    const client = new Client("http://soundspan.test");
    const stop = new AbortController();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    stop.abort();
    await assert.rejects(client.getTidalStreamingStatus(stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.getAlbumMappings("album", stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.matchTidalBatch([song], stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.getYtMusicStatus(stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.matchYtMusicBatch([song], stop.signal), {
        name: "AbortError",
    });
    assert.equal(fetch.mock.callCount(), 0);
});

test("album IDs stay within the mapping path and batches use the existing POST payload", async (t) => {
    const client = new Client("http://soundspan.test");
    const calls: unknown[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            calls.push([
                new URL(url).pathname,
                init.method ?? "GET",
                init.body ?? null,
            ]);
            return Response.json({ matches: [null], mappings: [] });
        },
    );
    await client.getAlbumMappings("a/b?size=42");
    await client.matchTidalBatch([song]);
    await client.matchYtMusicBatch([song]);
    assert.deepEqual(calls, [
        ["/api/track-mappings/album/a%2Fb%3Fsize%3D42", "GET", null],
        [
            "/api/tidal-streaming/match-batch",
            "POST",
            JSON.stringify({ tracks: [song] }),
        ],
        [
            "/api/ytmusic/match-batch",
            "POST",
            JSON.stringify({ tracks: [song] }),
        ],
    ]);
});

test("abandoned TIDAL browse requests cannot join a new connection", async (t) => {
    const client = new Client("http://soundspan.test");
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    const stop = new AbortController();
    stop.abort();
    for (const read of [
        () => client.getTidalHomeShelves(stop.signal),
        () => client.getTidalExploreShelves(stop.signal),
        () => client.getTidalGenres(stop.signal),
        () => client.getTidalMoods(stop.signal),
        () => client.getTidalMixes(stop.signal),
    ]) {
        await assert.rejects(read(), { name: "AbortError" });
    }
    assert.equal(fetch.mock.callCount(), 0);
});
