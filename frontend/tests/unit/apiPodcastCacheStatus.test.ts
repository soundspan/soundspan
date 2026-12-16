import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithPodcasts } from "../../lib/api/podcasts";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithPodcasts(ApiClientCore) {}
const client = () => new Client("http://soundspan.test");
const status = { cached: false, downloading: true, downloadProgress: 45 };

test("status describes the requested episode and only exposes playback fields", async (t) => {
    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        urls.push(new URL(url).pathname);
        return Response.json({ ...status, episodeId: "e?1", path: false });
    });
    assert.deepEqual(
        await client().getPodcastEpisodeCacheStatus("s#1", "e?1"),
        status,
    );
    assert.deepEqual(urls, ["/api/podcasts/s%231/episodes/e%3F1/cache-status"]);
});

test("invalid, mismatched and out-of-range cache data never enables a reload", async (t) => {
    const valid = { ...status, episodeId: "episode" };
    const replies = [
        null,
        [],
        status,
        { ...valid, episodeId: "other" },
        { ...valid, cached: "yes" },
        { ...valid, downloading: 1 },
        { ...valid, downloadProgress: 101 },
        { ...valid, downloadProgress: -1 },
        { ...valid, downloadProgress: "10" },
    ];
    const api = client();
    let index = 0;
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(replies[index++]),
    );
    for (const _reply of replies) {
        await assert.rejects(
            api.getPodcastEpisodeCacheStatus("show", "episode"),
            { message: "Invalid podcast cache status" },
        );
    }
    assert.equal(index, replies.length);
});

test("invalid paths and abandoned cache checks stop before transport", async (t) => {
    const api = client();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
        api.getPodcastEpisodeCacheStatus("show", "episode", stop.signal),
        { name: "AbortError" },
    );
    for (const id of ["", ".", "..", "bad/path", "bad\\path"]) {
        await assert.rejects(
            api.getPodcastEpisodeCacheStatus(id, "episode"),
            RangeError,
        );
        await assert.rejects(
            api.getPodcastEpisodeCacheStatus("show", id),
            RangeError,
        );
    }
    assert.equal(fetch.mock.callCount(), 0);
});
