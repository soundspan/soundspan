import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithLibrary } from "../../lib/api/library";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithLibrary(ApiClientCore) {}

function stub(t: TestContext, status: number, data: unknown) {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(data, { status }),
    );
    return new Client("http://soundspan.test");
}

test("reports the state of a scan that the server still knows", async (t) => {
    const status = { status: "active", progress: 40, result: null };
    assert.deepEqual(
        await stub(t, 200, status).getScanStatus("scan-1"),
        status,
    );
});

test("counts a scan that the server removed as completed", async (t) => {
    const client = stub(t, 404, { error: "Job not found" });
    assert.deepEqual(await client.getScanStatus("coalesced-library-scan"), {
        status: "completed",
        progress: 100,
    });
});

test("keeps other failures", async (t) => {
    const client = stub(t, 403, { error: "Admin access required" });
    await assert.rejects(client.getScanStatus("scan-1"));
});
