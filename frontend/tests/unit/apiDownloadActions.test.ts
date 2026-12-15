import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithDownloads } from "../../lib/api/downloads";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithDownloads(ApiClientCore) {}

test("an accepted album stop returns pending without replaying the request", async (t) => {
    const expected: Awaited<ReturnType<Client["deleteDownload"]>> = {
        success: true,
        status: "pending",
        deleted: false,
    };
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json(expected, { status: 202 }),
    );
    const client = new Client("http://soundspan.test");
    assert.deepEqual(await client.deleteDownload("album"), expected);
    assert.equal(fetch.mock.callCount(), 1);
});

test("a download ID cannot select a collection action or another path", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ success: true }),
    );
    const client = new Client("http://soundspan.test");
    for (const id of [
        "",
        "clear-all",
        "CLEAR-ALL",
        "..",
        "a/b",
        "?x",
        " a",
        "x".repeat(257),
    ]) {
        await assert.rejects(client.deleteDownload(id), /Invalid download ID/);
        await assert.rejects(
            client.clearDownloadFromHistory(id),
            /Invalid download ID/,
        );
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test("stop and dismiss use different method and path pairs", async (t) => {
    const requests: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (input: string, init?: RequestInit) => {
            requests.push([init?.method, new URL(input).pathname].join(" "));
            return Response.json({
                success: true,
                status: "cancelled",
                deleted: false,
            });
        },
    );
    const client = new Client("http://soundspan.test");
    await client.deleteDownload("job-123");
    await client.clearDownloadFromHistory("job-123");
    assert.deepEqual(requests, [
        "DELETE /api/downloads/job-123",
        "POST /api/notifications/downloads/job-123/clear",
    ]);
});
