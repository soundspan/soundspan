import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithListeningPreferences } from "../../lib/api/listeningPreferences";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithListeningPreferences(ApiClientCore) {}

test("malformed preferences are rejected instead of read as a pending setup", async (t) => {
    const client = new Client("http://soundspan.test");
    let body: unknown;
    t.mock.method(globalThis, "fetch", async () => Response.json(body));
    const valid = { status: null, artists: [], genres: [] };
    for (const malformed of [
        [],
        { ...valid, status: "UNKNOWN" },
        { ...valid, artists: [{ preferenceId: "p", name: "No artist id" }] },
        { ...valid, genres: ["dub"] },
    ]) {
        body = malformed;
        await assert.rejects(client.getListeningPreferences(), /Invalid/);
    }
    body = valid;
    assert.deepEqual(await client.getListeningPreferences(), valid);
});

test("skip and reset accept an empty reply", async (t) => {
    const client = new Client("http://soundspan.test");
    const sent: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            sent.push(`${init.method} ${new URL(url).pathname}`);
            return new Response(null, { status: 204 });
        },
    );
    await client.skipListeningPreferences();
    await client.resetListeningPreferences();
    assert.equal(sent.length, 2);
    assert.match(sent[0], /^POST .*\/listening-preferences\/skip$/);
    assert.match(sent[1], /^DELETE .*\/listening-preferences$/);
});

test("both pickers share one option shape and pass the search and cursor", async (t) => {
    const client = new Client("http://soundspan.test");
    const queries: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        queries.push(searchParams.toString());
        const item = pathname.endsWith("/artists")
            ? { artistId: "a", name: "A", local: true }
            : { genre: "dub", label: "Dub", local: false };
        return Response.json({ items: [item], nextCursor: "next" });
    });
    const page = { q: "d&b", cursor: "abc" };
    assert.deepEqual(await client.getListeningOptions("artists", page), {
        items: [{ value: "a", label: "A", local: true }],
        nextCursor: "next",
    });
    assert.deepEqual(await client.getListeningOptions("genres", { q: "" }), {
        items: [{ value: "dub", label: "Dub", local: false }],
        nextCursor: "next",
    });
    assert.deepEqual(queries, ["q=d%26b&cursor=abc", ""]);
});
