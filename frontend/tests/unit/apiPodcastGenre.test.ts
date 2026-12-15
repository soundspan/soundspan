import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithPodcasts } from "../../lib/api/podcasts";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithPodcasts(ApiClientCore) {}
const client = () => new Client("http://soundspan.test");

test("genre pages preserve the offset and use the external ID when the string ID is missing", async (t) => {
    const targets: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string) => {
        targets.push(new URL(input).pathname + new URL(input).search);
        return Response.json([
            { itunesId: 42, title: "First" },
            { id: "53", title: "Second", author: "Host" },
        ]);
    });
    const results = await client().getPodcastsByGenrePaginated(1303, 20, 40);
    assert.deepEqual(targets, [
        "/api/podcasts/discover/genre/1303?limit=20&offset=40",
    ]);
    assert.deepEqual(
        results.map((item) => [item.id, item.title, item.author]),
        [
            ["42", "First", undefined],
            ["53", "Second", "Host"],
        ],
    );
});

test("unusable links, malformed responses and oversized genre pages fail without exposing payloads", async (t) => {
    const show = { id: "1", title: "First" };
    const pages: unknown[] = [
        null,
        {},
        [null],
        [{ title: "Missing ID" }],
        [{ id: "../private-marker", title: "Bad path" }],
        [{ id: "1", title: " " }],
        [{ ...show, title: {} }],
        [show, show],
    ];
    const api = client();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json(pages.shift()),
    );
    for (let i = 0; i < 8; i++) {
        await assert.rejects(api.getPodcastsByGenrePaginated(1303, 1, 0), {
            message: "Invalid podcast genre page",
        });
    }
    assert.equal(fetch.mock.callCount(), 8);
});

test("leaving the genre aborts the page request", async (t) => {
    const stop = new AbortController();
    let signal: AbortSignal | null | undefined;
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: string, init: RequestInit) => {
            signal = init.signal;
            return new Response("[]");
        },
    );
    stop.abort();
    await assert.rejects(
        client().getPodcastsByGenrePaginated(1303, 20, 0, stop.signal),
        { name: "AbortError" },
    );
    assert.equal(signal, undefined);
});

test("invalid page parameters never start a request", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json([]),
    );
    for (const [genre, limit, offset] of [
        [NaN, 20, 0],
        [1, -1, 0],
        [1, 51, 0],
        [1, 20, -1],
        [1, 20, 0.5],
    ]) {
        await assert.rejects(
            client().getPodcastsByGenrePaginated(genre, limit, offset),
            RangeError,
        );
    }
    assert.equal(fetch.mock.callCount(), 0);
});
