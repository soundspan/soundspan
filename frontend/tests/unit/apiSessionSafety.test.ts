import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithAuth } from "../../lib/api/auth";

GlobalRegistrator.register();
class Client extends WithAuth(ApiClientCore) {}
const base = "http://soundspan.test";
beforeEach(() => localStorage.clear());
after(() => GlobalRegistrator.unregister());

test("request logs keep status but exclude share paths and error bodies", async (t) => {
    const log = t.mock.method(console, "error", () => undefined);
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(
            { error: "body-marker", detail: { url: "cause-marker" } },
            { status: 503 },
        ),
    );
    await assert.rejects(
        new Client(base).get("/share/path-marker?token=query-marker"),
        { status: 503 },
    );
    const emitted = JSON.stringify(
        log.mock.calls.map((call) => call.arguments),
    );
    assert.doesNotMatch(emitted, /marker/);
    assert.match(emitted, /503/);
});

test("sign-out drops local credentials before the remote response even offline", async (t) => {
    const client = new Client(base);
    client.setToken("first", "pair");
    const response = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", () => response.promise);
    const pending = client.logout();
    const current = client.getToken();
    const restored = new Client(base).getToken();
    response.reject(new Error("offline"));
    await assert.rejects(pending, /offline/);
    assert.equal(current, null);
    assert.equal(restored, null);
    assert.equal(client.getRefreshToken(), null);
});

test("access-only login does not inherit a previous refresh credential", () => {
    const client = new Client(base);
    client.setToken("first", "pair");
    client.setToken("second");
    assert.equal(client.getRefreshToken(), null);
    assert.equal(new Client(base).getToken(), "second");
});

test("a refresh in one tab cannot overwrite a different login in another", async (t) => {
    const first = new Client(base);
    first.setToken("first", "pair");
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/refresh")) {
            started.resolve();
            return response.promise;
        }
        return Response.json({ code: "AUTH_REQUIRED" }, { status: 401 });
    });
    const read = first.get("/private");
    await started.promise;
    const second = new Client(base);
    second.setToken("second", "next-pair");
    response.resolve(
        Response.json({ token: "stale", refreshToken: "stale-pair" }),
    );
    await assert.rejects(read);
    assert.equal(new Client(base).getToken(), "second");
    assert.equal(second.getRefreshToken(), "next-pair");
});

test("debug proxy logs exclude sensitive paths and untrusted network details", async (t) => {
    const { proxyRequest } = await import("../../lib/apiProxy");
    const prior = process.env.PROXY_DEBUG_ERRORS;
    process.env.PROXY_DEBUG_ERRORS = "true";
    t.after(() => {
        if (prior === undefined) delete process.env.PROXY_DEBUG_ERRORS;
        else process.env.PROXY_DEBUG_ERRORS = prior;
    });
    const log = t.mock.method(console, "error", () => undefined);
    t.mock.method(globalThis, "fetch", async () => {
        throw Object.assign(new Error("cause-marker"), { code: "code-marker" });
    });
    const response = await proxyRequest(
        new Request(base + "?token=query-marker"),
        "api/share-links/access/path-marker",
    );
    assert.equal(response.status, 503);
    assert.equal(log.mock.callCount(), 1);
    assert.doesNotMatch(
        JSON.stringify(log.mock.calls.map((c) => c.arguments)),
        /marker/,
    );
});

test("a successful login response arriving after logout cannot restore a session", async (t) => {
    const client = new Client(base);
    const response = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", () => response.promise);
    const pending = client.login("user", "fixture");
    client.clearToken();
    response.resolve(
        Response.json({ token: "late", refreshToken: "late-pair" }),
    );
    await assert.rejects(pending);
    assert.equal(client.getToken(), null);
});

test("ending a session releases its visibility listener", (t) => {
    const add = t.mock.method(document, "addEventListener");
    const remove = t.mock.method(document, "removeEventListener");
    const client = new Client(base);
    const payload = btoa(
        JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    );
    client.setToken("fixture." + payload + ".test", "pair");
    client.clearToken();
    const listener = add.mock.calls.find(
        (c) => c.arguments[0] === "visibilitychange",
    )?.arguments[1];
    assert.ok(listener);
    assert.ok(remove.mock.calls.some((c) => c.arguments[1] === listener));
});

test("an old account response cannot reach the next account's view", async (t) => {
    const client = new Client(base);
    client.setToken("first", "pair");
    const response = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", () => response.promise);
    const pending = client.get("/private");
    client.setToken("second", "next-pair");
    response.resolve(Response.json({ account: "first" }));
    await assert.rejects(pending, /Session changed/);
    assert.equal(client.getToken(), "second");
});

for (const status of [401, 200]) {
    test(`a late refresh (${status}) cannot replace a rotation loaded from storage`, async (t) => {
        const client = new Client(base);
        client.setToken("first", "old-refresh");
        const started = Promise.withResolvers<void>();
        const response = Promise.withResolvers<Response>();
        t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
            if (!String(url).endsWith("/refresh")) {
                return Response.json(
                    { code: "AUTH_REQUIRED" },
                    { status: 401 },
                );
            }
            started.resolve();
            return response.promise;
        });
        const read = client.get("/private");
        await started.promise;
        localStorage.setItem("auth_token", "rotated");
        localStorage.setItem("refresh_token", "new-refresh");
        await client.initToken();
        response.resolve(Response.json({ token: "obsolete" }, { status }));
        await assert.rejects(read);
        assert.equal(client.getToken(), "rotated");
        assert.equal(client.getRefreshToken(), "new-refresh");
    });
}

for (const status of [200, 204, 400]) {
    test(`account switches discard old mutation responses (${status})`, async (t) => {
        const client = new Client(base);
        client.setToken("first");
        const response = Promise.withResolvers<Response>();
        t.mock.method(globalThis, "fetch", () => response.promise);
        const pending = client.post("/share-links", {});
        client.setToken("second");
        response.resolve(
            status === 204
                ? new Response(null, { status })
                : Response.json(
                      { error: "old-account", token: "old-private" },
                      { status },
                  ),
        );
        await assert.rejects(pending, /Session changed/);
    });
}

test("a tab with superseded credentials cannot send pending work", async (t) => {
    const client = new Client(base);
    client.setToken("first");
    const replacement = new Client(base);
    replacement.setToken("second");
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ saved: true }),
    );
    await assert.rejects(
        client.post("/a", { fixture: true }),
        /Session changed/,
    );
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(replacement.getToken(), "second");
});

const signIns = {
    local: (client: Client) => client.login("listener", "fixture"),
    oidc: (client: Client) => client.exchangeOidcCode("fixture"),
    link: (client: Client) =>
        client.confirmOidcLink({ linkToken: "test", password: "fixture" }),
    invite: (client: Client) =>
        client.redeemOidcInvite({ inviteToken: "test", inviteCode: "fixture" }),
    register: (client: Client) =>
        client.register({
            inviteCode: "test",
            username: "listener",
            displayName: "Listener",
            password: "fixture",
            confirmPassword: "fixture",
            email: "fixture@example.test",
        }),
};

for (const [name, signIn] of Object.entries(signIns)) {
    test(`${name} cannot publish a completed sign-in after local logout`, async (t) => {
        const client = new Client(base);
        const reply = Promise.withResolvers<unknown>();
        t.mock.method(client, "request", () => reply.promise);
        const pending = signIn(client);
        reply.resolve({
            token: "obsolete",
            refreshToken: "obsolete-pair",
            user: { id: "1", username: "listener", role: "user" },
        });
        client.clearToken();
        await assert.rejects(pending, /Session changed/);
        assert.equal(client.getToken(), null);
        assert.equal(client.getRefreshToken(), null);
    });
}

test("a malformed credential pair cannot replace a valid session", async (t) => {
    const client = new Client(base);
    client.setToken("active", "active-pair");
    const responses = [
        { token: "  " },
        { token: 123 },
        { token: "next", refreshToken: {} },
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(responses.shift()),
    );
    for (let index = 0; index < 3; index++) {
        await assert.rejects(
            client.login("listener", "fixture"),
            /Invalid sign-in response/,
        );
        assert.equal(client.getToken(), "active");
        assert.equal(client.getRefreshToken(), "active-pair");
    }
});

test("a second factor challenge never installs credentials", async (t) => {
    const client = new Client(base);
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ requires2FA: true, token: "premature" }),
    );
    const reply = await client.login("listener", "fixture");
    assert.equal(reply.requires2FA, true);
    assert.equal(client.getToken(), null);
});

test("local sign-in retains the flat user format", async (t) => {
    const client = new Client(base);
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            id: "1",
            username: "listener",
            role: "user",
            token: "signed-in",
        }),
    );
    const user = await client.login("listener", "fixture");
    assert.equal(user.username, "listener");
    assert.equal(client.getToken(), "signed-in");
});
