import assert from "node:assert/strict";
import test, { after, beforeEach, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";

GlobalRegistrator.register();

class TestApiClient extends ApiClientCore {}

const originalFetch = globalThis.fetch;

beforeEach(() => {
    localStorage.clear();
});

after(() => {
    if (originalFetch) {
        globalThis.fetch = originalFetch;
    } else {
        Reflect.deleteProperty(globalThis, "fetch");
    }
    GlobalRegistrator.unregister();
});

function trackSessionExpiry(): { count: () => number; stop: () => void } {
    let eventCount = 0;
    const listener = () => {
        eventCount += 1;
    };
    window.addEventListener("auth:session-expired", listener);
    return {
        count: () => eventCount,
        stop: () =>
            window.removeEventListener("auth:session-expired", listener),
    };
}

function mockFetch(
    testContext: TestContext,
    responder: (url: string) => Response | Promise<Response>,
) {
    return testContext.mock.method(
        globalThis,
        "fetch",
        async (input: string | URL | Request) => responder(String(input)),
    );
}

test("refreshes for AUTH_REQUIRED and expires the session when refresh fails", async (testContext) => {
    const sessionExpiry = trackSessionExpiry();
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-old", "refresh-old");
    const fetchMock = mockFetch(testContext, (url) => {
        if (url.endsWith("/api/auth/refresh")) {
            return Response.json(
                { error: "Invalid refresh token" },
                { status: 401 },
            );
        }
        return Response.json(
            { error: "Not authenticated", code: "AUTH_REQUIRED" },
            { status: 401 },
        );
    });

    try {
        await assert.rejects(client.post("/system-settings/test-fanart"), {
            message: "Not authenticated",
            status: 401,
            data: {
                error: "Not authenticated",
                code: "AUTH_REQUIRED",
            },
        });
        assert.equal(fetchMock.mock.callCount(), 2);
        assert.equal(client.getToken(), null);
        assert.equal(localStorage.getItem("refresh_token"), null);
        assert.equal(sessionExpiry.count(), 1);
    } finally {
        sessionExpiry.stop();
        client.clearToken();
    }
});

test("preserves the session and response body for an unmarked upstream 401", async (testContext) => {
    const sessionExpiry = trackSessionExpiry();
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-current", "refresh-current");
    const fetchMock = mockFetch(testContext, () =>
        Response.json(
            { error: "Invalid Audiobookshelf API key" },
            { status: 401 },
        ),
    );

    try {
        await assert.rejects(
            client.post("/system-settings/test-audiobookshelf"),
            {
                message: "Invalid Audiobookshelf API key",
                status: 401,
                data: { error: "Invalid Audiobookshelf API key" },
            },
        );
        assert.equal(fetchMock.mock.callCount(), 1);
        assert.equal(client.getToken(), "access-current");
        assert.equal(localStorage.getItem("refresh_token"), "refresh-current");
        assert.equal(sessionExpiry.count(), 0);
    } finally {
        sessionExpiry.stop();
        client.clearToken();
    }
});

test("preserves the interactive-session message from a 403 response", async (testContext) => {
    const sessionExpiry = trackSessionExpiry();
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-current", "refresh-current");
    const fetchMock = mockFetch(testContext, () =>
        Response.json(
            { error: "Interactive session authentication required" },
            { status: 403 },
        ),
    );

    try {
        await assert.rejects(client.post("/api-keys"), {
            message: "Interactive session authentication required",
            status: 403,
            data: { error: "Interactive session authentication required" },
        });
        assert.equal(fetchMock.mock.callCount(), 1);
        assert.equal(client.getToken(), "access-current");
        assert.equal(sessionExpiry.count(), 0);
    } finally {
        sessionExpiry.stop();
        client.clearToken();
    }
});

test("keeps direct auth refresh 401 handling unchanged without the marker", async (testContext) => {
    const sessionExpiry = trackSessionExpiry();
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-old", "refresh-old");
    const fetchMock = mockFetch(testContext, () =>
        Response.json({ error: "Invalid refresh token" }, { status: 401 }),
    );

    try {
        await assert.rejects(client.post("/auth/refresh"), {
            message: "Not authenticated",
            status: 401,
            data: { error: "Invalid refresh token" },
        });
        assert.equal(fetchMock.mock.callCount(), 1);
        assert.equal(client.getToken(), null);
        assert.equal(localStorage.getItem("refresh_token"), null);
        assert.equal(sessionExpiry.count(), 1);
    } finally {
        sessionExpiry.stop();
        client.clearToken();
    }
});

test("an outage of the refresh is reported apart from a rejection", async (testContext) => {
    const { isSessionRejection } = await import("../../lib/api/core");
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-old", "refresh-old");
    let refreshStatus = 503;
    mockFetch(testContext, (url) =>
        url.endsWith("/api/auth/refresh")
            ? Response.json(
                  refreshStatus === 401 ? { code: "AUTH_REQUIRED" } : {},
                  { status: refreshStatus },
              )
            : Response.json({ code: "AUTH_REQUIRED" }, { status: 401 }),
    );
    const readFailure = () =>
        client.get("/plays").then(
            () => null,
            (error: unknown) => error,
        );

    const outage = await readFailure();
    assert.equal((outage as { status?: number }).status, 401);
    assert.equal(isSessionRejection(outage), false);
    assert.equal(client.getToken(), "access-old");

    refreshStatus = 401;
    assert.equal(isSessionRejection(await readFailure()), true);
    client.setToken("access-only");
    assert.equal(isSessionRejection(await readFailure()), true);
});

/** Records whether each ended session was a rejection by soundspan. */
function trackRejections(testContext: TestContext): boolean[] {
    const rejections: boolean[] = [];
    const listener = (event: Event) =>
        rejections.push((event as CustomEvent).detail.isRejected);
    window.addEventListener("auth:session-expired", listener);
    testContext.after(() =>
        window.removeEventListener("auth:session-expired", listener),
    );
    return rejections;
}

for (const [name, answer, isRejected] of [
    [
        "soundspan",
        () =>
            Response.json(
                { error: "Token invalidated", code: "AUTH_REQUIRED" },
                { status: 401 },
            ),
        true,
    ],
    [
        "a gateway with a page",
        () => new Response("<html>Sign in</html>", { status: 401 }),
        false,
    ],
    [
        "a gateway with foreign JSON",
        () => Response.json({ message: "denied" }, { status: 403 }),
        false,
    ],
] as const) {
    test(`a refresh denied by ${name} is a rejection: ${isRejected}`, async (testContext) => {
        const { isSessionRejection } = await import("../../lib/api/core");
        const rejections = trackRejections(testContext);
        const client = new TestApiClient("http://soundspan.test");
        client.setToken("access-old", "refresh-old");
        mockFetch(testContext, (url) =>
            url.endsWith("/api/auth/refresh")
                ? answer()
                : Response.json({ code: "AUTH_REQUIRED" }, { status: 401 }),
        );
        const error = await client.get("/auth/me").then(
            () => null,
            (reason: unknown) => reason,
        );
        assert.deepEqual(rejections, [isRejected]);
        assert.equal(isSessionRejection(error), isRejected);
        assert.equal(client.getToken(), null);
    });
}

test("a rejection ends a session that has no refresh token", async (testContext) => {
    const rejections = trackRejections(testContext);
    const client = new TestApiClient("http://soundspan.test");
    mockFetch(testContext, () =>
        Response.json({ code: "AUTH_REQUIRED" }, { status: 401 }),
    );
    // A page without a session has none to end.
    await assert.rejects(client.get("/tracks/1"), { status: 401 });
    assert.deepEqual(rejections, []);

    client.setToken("access-only");
    await assert.rejects(client.get("/tracks/1"), { status: 401 });
    assert.deepEqual(rejections, [true]);
    assert.equal(client.getToken(), null);
    assert.deepEqual(client.getSessionExpiry(), { isRejected: true });
    client.setToken("next-access");
    assert.equal(client.getSessionExpiry(), null);
});

test("a late rejection of an older session leaves the next one alone", async (testContext) => {
    const rejections = trackRejections(testContext);
    const answer = Promise.withResolvers<Response>();
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-only");
    mockFetch(testContext, () => answer.promise);
    const pending = assert.rejects(client.get("/tracks/1"));
    client.clearToken();
    client.setToken("next-access");
    answer.resolve(Response.json({ code: "AUTH_REQUIRED" }, { status: 401 }));
    await pending;
    assert.deepEqual(rejections, []);
    assert.equal(client.getToken(), "next-access");
});

test("a gateway answer does not end a session without a refresh token", async (testContext) => {
    const rejections = trackRejections(testContext);
    const client = new TestApiClient("http://soundspan.test");
    client.setToken("access-only");
    mockFetch(testContext, () =>
        Response.json({ message: "Sign in" }, { status: 401 }),
    );
    await assert.rejects(client.get("/tracks/1"), { status: 401 });
    assert.deepEqual(rejections, []);
    assert.equal(client.getToken(), "access-only");
});
