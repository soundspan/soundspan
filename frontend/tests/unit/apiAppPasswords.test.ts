import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { WithAuth } from "../../lib/api/auth";
import { ApiClientCore } from "../../lib/api/core";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithAuth(ApiClientCore) {}

const metadata = {
    id: "app1",
    displayName: "Player",
    createdAt: "2026-08-15T12:00:00.000Z",
    lastUsedAt: null,
};
function stub(t: TestContext, data: unknown) {
    t.mock.method(globalThis, "fetch", async () => Response.json(data));
    return new Client("http://soundspan.test");
}

test("the list returns metadata alone, even if the server adds extra fields", async (t) => {
    const row = {
        ...metadata,
        secret: "private-marker",
        encryptedSecret: "private-marker",
    };
    const client = stub(t, { appPasswords: [row], private: "private-marker" });
    const result = await client.listAppPasswords();
    assert.equal(JSON.stringify(result).includes("private-marker"), false);
    assert.deepEqual(result, { appPasswords: [metadata] });
});

const malformed = [
    null,
    [],
    { appPasswords: null },
    { appPasswords: [null] },
    { appPasswords: [metadata, { ...metadata }] },
    { appPasswords: [{ ...metadata, id: ".." }] },
    { appPasswords: [{ ...metadata, id: "ABC" }] },
    { appPasswords: [{ ...metadata, id: "app-2" }] },
    { appPasswords: [{ ...metadata, id: "app_3" }] },
    { appPasswords: [{ ...metadata, createdAt: "2026-02-31T12:00:00.000Z" }] },
    { appPasswords: [{ ...metadata, displayName: {} }] },
    { appPasswords: [{ ...metadata, createdAt: "invalid" }] },
    { appPasswords: [{ ...metadata, lastUsedAt: 1 }] },
    {
        appPasswords: Array.from({ length: 21 }, (_, i) => ({
            ...metadata,
            id: "app" + i,
        })),
    },
];
for (const [index, value] of malformed.entries())
    test("app passwords reject malformed list " + index, async (t) => {
        const client = stub(t, value);
        await assert.rejects(client.listAppPasswords(), {
            message: "Invalid app password list",
        });
    });

test("accepts the full active list and valid last use dates", async (t) => {
    const appPasswords = Array.from({ length: 20 }, (_, i) => ({
        ...metadata,
        id: "app" + i,
        lastUsedAt: metadata.createdAt,
    }));
    assert.deepEqual(await stub(t, { appPasswords }).listAppPasswords(), {
        appPasswords,
    });
});

test("creation returns the one-time value and only public metadata", async (t) => {
    const appPassword = { ...metadata, secret: "ssap_" + "aB0_".repeat(8) };
    const client = stub(t, {
        appPassword: { ...appPassword, extra: "private-marker" },
    });
    const result = await client.createAppPassword("Player");
    assert.equal(JSON.stringify(result).includes("private-marker"), false);
    assert.deepEqual(result, { appPassword });
});

for (const [index, data] of [
    null,
    { appPassword: metadata },
    { appPassword: { ...metadata, secret: "  " } },
    { appPassword: { ...metadata, secret: "Private diagnostic" } },
    { appPassword: { ...metadata, secret: "ssap_short" } },
    { appPassword: { ...metadata, secret: "ssap_" + "/".repeat(32) } },
    { appPassword: { ...metadata, id: null, secret: "private-marker" } },
].entries())
    test("creation rejects malformed response " + index, async (t) => {
        await assert.rejects(stub(t, data).createAppPassword("Player"), {
            message: "Invalid app password response",
        });
    });

test("a malformed acknowledgment cannot confirm revocation", async (t) => {
    const client = stub(t, { error: "private-marker" });
    await assert.rejects(client.revokeAppPassword("app1"), {
        message: "Invalid app password response",
    });
});

test("a cancelled list never starts a request", async (t) => {
    const client = stub(t, { appPasswords: [] });
    const pending = client.listAppPasswords(AbortSignal.abort());
    await assert.rejects(pending, { name: "AbortError" });
});
