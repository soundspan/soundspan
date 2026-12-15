import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { ApiClientCore } from "../../lib/api/core";

class Client extends ApiClientCore {
    override getRefreshToken() {
        return this.getToken() ? "fixture" : null;
    }
}

function setup(t: TestContext) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const client = new Client("http://soundspan.test");
    client.setToken("first");
    t.after(() => client.clearToken());
    return client;
}

function stalled(status = 200) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
        cancel() {
            cancelled = true;
        },
    });
    return {
        response: new Response(body, { status }),
        released: () => cancelled && !body.locked,
    };
}

const marked = () => Response.json({ code: "AUTH_REQUIRED" }, { status: 401 });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function settled(request: Promise<unknown>) {
    const result = await Promise.race([
        request.then(
            () => "succeeded",
            (error: unknown) => error,
        ),
        flush().then(() => "pending"),
    ]);
    assert.ok(result instanceof Error, String(result));
    // Aborting a pipe schedules stream shutdown independently of the caller.
    await flush();
    return result;
}

for (const status of [200, 401, 503]) {
    test(`deadline includes a stalled ${status} body and releases a shared GET`, async (t) => {
        const client = setup(t);
        const stream = stalled(status);
        const fetch = t.mock.method(globalThis, "fetch", async () =>
            stream.released() ? Response.json({ ok: true }) : stream.response,
        );
        const read = () => client.request("/a", { timeoutMs: 25 });
        const both = Promise.all([read(), read()]);
        await flush();
        const failure = settled(both);
        t.mock.timers.tick(25);
        assert.partialDeepStrictEqual(
            { ...(await failure) },
            {
                status: 408,
                data: { timeoutMs: 25 },
            },
        );
        assert.equal(stream.released(), true);
        assert.equal(fetch.mock.callCount(), 1);
        assert.deepEqual(await read(), { ok: true });
        assert.equal(fetch.mock.callCount(), 2);
        assert.equal(client.getToken(), "first");
    });

    test(`caller can cancel during a ${status} body read`, async (t) => {
        const client = setup(t);
        const stream = stalled(status);
        const controller = new AbortController();
        const fetch = t.mock.method(
            globalThis,
            "fetch",
            async () => stream.response,
        );
        const request = client.request("/a", { signal: controller.signal });
        await flush();
        const failure = settled(request);
        controller.abort(new Error("page closed"));
        assert.equal(await failure, controller.signal.reason);
        assert.equal(stream.released(), true);
        assert.equal(getEventListeners(controller.signal, "abort").length, 0);
        assert.equal(fetch.mock.callCount(), 1);
    });
}

test("an already cancelled caller never dispatches a request", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    await assert.rejects(
        client.request("/a", { signal: AbortSignal.abort() }),
        { name: "AbortError" },
    );
    assert.equal(fetch.mock.callCount(), 0);
});

test("a deadline outside the supported timer range fails before dispatch", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    for (const timeoutMs of [0, -1, 0.5, Infinity, NaN, 2_147_483_648]) {
        await assert.rejects(client.request("/a", { timeoutMs }), RangeError);
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test("a completed body detaches cancellation and clears its timeout", async (t) => {
    const client = setup(t);
    const controller = new AbortController();
    let sent: AbortSignal | undefined;
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, options: RequestInit) => {
            sent = options.signal ?? undefined;
            return Response.json({ ok: true });
        },
    );
    await client.request("/a", { signal: controller.signal, timeoutMs: 10 });
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    t.mock.timers.tick(10);
    controller.abort();
    assert.equal(sent?.aborted, false);
});

for (const cause of ["timeout", "abort"]) {
    test(`one refresh waiter can ${cause} without cancelling a peer or retrying`, async (t) => {
        const client = setup(t);
        const controller = new AbortController();
        const rotation = Promise.withResolvers<Response>();
        const fetch = t.mock.method(
            globalThis,
            "fetch",
            async (input: unknown) => {
                if (String(input).endsWith("/refresh")) return rotation.promise;
                return client.getToken() === "first"
                    ? marked()
                    : Response.json({ ok: true });
            },
        );
        const first = client.request("/a", {
            signal: controller.signal,
            timeoutMs: 25,
        });
        const second = client.request("/b", { timeoutMs: 50 });
        await flush();
        assert.equal(fetch.mock.callCount(), 3);
        const failure = settled(first);
        if (cause === "timeout") t.mock.timers.tick(25);
        else controller.abort();
        if (cause === "timeout")
            assert.partialDeepStrictEqual(
                { ...(await failure) },
                { status: 408 },
            );
        else assert.equal(await failure, controller.signal.reason);
        rotation.resolve(Response.json({ token: "next" }));
        assert.deepEqual(await second, { ok: true });
        assert.equal(fetch.mock.callCount(), 4);
        assert.equal(client.getToken(), "next");
        assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    });
}

test("retried request body only gets the time left after refreshing", async (t) => {
    const client = setup(t);
    const stream = stalled();
    const rotation = Promise.withResolvers<Response>();
    const fetch = t.mock.method(globalThis, "fetch", async (input: unknown) => {
        if (String(input).endsWith("/refresh")) return rotation.promise;
        return client.getToken() === "first" ? marked() : stream.response;
    });
    const read = client.request("/a", { timeoutMs: 25 });
    await flush();
    t.mock.timers.tick(20);
    rotation.resolve(Response.json({ token: "next" }));
    await flush();
    assert.equal(fetch.mock.callCount(), 3);
    const failure = settled(read);
    t.mock.timers.tick(5);
    assert.partialDeepStrictEqual({ ...(await failure) }, { status: 408 });
    assert.equal(stream.released(), true);
});

test("a stalled refresh body cannot hold a caller or the next rotation", async (t) => {
    const client = setup(t);
    const stream = stalled();
    const fetch = t.mock.method(globalThis, "fetch", async (input: unknown) => {
        if (String(input).endsWith("/refresh"))
            return stream.released()
                ? Response.json({ token: "new" })
                : stream.response;
        return client.getToken() === "first"
            ? marked()
            : Response.json({ ok: true });
    });
    const pending = client.request("/a", { timeoutMs: 60_000 });
    await flush();
    const failure = settled(pending);
    t.mock.timers.tick(30_000);
    assert.partialDeepStrictEqual({ ...(await failure) }, { status: 401 });
    assert.equal(stream.released(), true);
    assert.equal(client.getToken(), "first");
    assert.deepEqual(await client.get("/a"), { ok: true });
    assert.equal(fetch.mock.callCount(), 5);
});

for (const status of [401, 503]) {
    test(`discard an unused ${status} refresh body`, async (t) => {
        const client = setup(t);
        const stream = stalled(status);
        t.mock.method(globalThis, "fetch", async (input: unknown) =>
            String(input).endsWith("/refresh") ? stream.response : marked(),
        );
        await assert.rejects(client.get("/a"), { status: 401 });
        assert.equal(stream.released(), true);
        assert.equal(client.getToken(), status === 401 ? null : "first");
    });
}

test("aborting during a transient transport backoff suppresses retry", async (t) => {
    const client = setup(t);
    const controller = new AbortController();
    const fetch = t.mock.method(globalThis, "fetch", async () => {
        throw Object.assign(new Error("transient"), { status: 408 });
    });
    const request = client.request("/a", { signal: controller.signal });
    await flush();
    const failure = settled(request);
    controller.abort();
    assert.equal(await failure, controller.signal.reason);
    t.mock.timers.tick(500);
    await flush();
    assert.equal(fetch.mock.callCount(), 1);
});

test("one early timeout retry for reads, none for mutations", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(globalThis, "fetch", async () => {
        throw Object.assign(new Error("transient"), { status: 408 });
    });
    await assert.rejects(client.post("/a"), /transient/);
    const read = client.get("/a");
    await flush();
    assert.equal(fetch.mock.callCount(), 2);
    t.mock.timers.tick(350);
    await assert.rejects(read, /transient/);
    assert.equal(fetch.mock.callCount(), 3);
});

test("recurring auth failures exhaust two refresh attempts", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(globalThis, "fetch", async (input: unknown) =>
        String(input).endsWith("/refresh")
            ? Response.json({ token: "new" })
            : marked(),
    );
    await assert.rejects(client.get("/a"), { status: 401 });
    assert.equal(fetch.mock.callCount(), 5);
});

test("a transport that resolves after the deadline releases its late response", async (t) => {
    const client = setup(t);
    const arrival = Promise.withResolvers<Response>();
    const stream = stalled();
    const fetch = t.mock.method(globalThis, "fetch", () => arrival.promise);
    const request = client.request("/a", { timeoutMs: 10 });
    const failure = settled(request);
    t.mock.timers.tick(10);
    assert.partialDeepStrictEqual({ ...(await failure) }, { status: 408 });
    arrival.resolve(stream.response);
    await flush();
    assert.equal(stream.released(), true);
    assert.equal(fetch.mock.callCount(), 1);
});

test("a late refresh response cannot rotate a timed-out request", async (t) => {
    const client = setup(t);
    const arrival = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", async (input: unknown) =>
        String(input).endsWith("/refresh") ? arrival.promise : marked(),
    );
    const pending = client.request("/a", { timeoutMs: 60_000 });
    await flush();
    const failure = settled(pending);
    t.mock.timers.tick(30_000);
    assert.partialDeepStrictEqual({ ...(await failure) }, { status: 401 });
    arrival.resolve(Response.json({ token: "late" }));
    await flush();
    assert.equal(client.getToken(), "first");
});

test("the time budget is checked before returning even if timers cannot fire", async (t) => {
    const client = setup(t);
    t.mock.method(globalThis, "fetch", async () => {
        t.mock.timers.setTime(100_011);
        return Response.json({ ok: true });
    });
    await assert.rejects(client.request("/a", { timeoutMs: 10 }), {
        status: 408,
    });
});

test("error bodies that are not objects keep HTTP status and Retry-After", async (t) => {
    const client = setup(t);
    t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response("null", {
                status: 503,
                headers: { "Retry-After": "3" },
            }),
    );
    await assert.rejects(client.get("/a"), { status: 503, retryAfterMs: 3000 });
    assert.equal(client.getToken(), "first");
});

test("invalid JSON does not include the response text in the error", async (t) => {
    const client = setup(t);
    t.mock.method(
        globalThis,
        "fetch",
        async () => new Response("private-marker"),
    );
    await assert.rejects(client.get("/a"), (error: unknown) => {
        assert.ok(error instanceof SyntaxError);
        assert.doesNotMatch(error.message, /private-marker/);
        return true;
    });
});

test("a server 408 is an HTTP response and does not trigger a transport retry", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ error: "upstream" }, { status: 408 }),
    );
    await assert.rejects(client.get("/a"), {
        status: 408,
        message: "upstream",
    });
    assert.equal(fetch.mock.callCount(), 1);
});

test("JSON and restore retries reject malformed and overflowing delay headers", async (t) => {
    const { parseRetryAfterMs } = await import("../../lib/api/backup");
    const client = setup(t);
    let value = "";
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(
            { error: "busy" },
            { status: 429, headers: { "Retry-After": value } },
        ),
    );
    for (value of ["-5", "2.5", "1e2", "9".repeat(350)]) {
        await assert.rejects(client.get("/a"), {
            status: 429,
            retryAfterMs: undefined,
        });
        assert.equal(parseRetryAfterMs(value), null);
    }
});

test("GETs with different explicit headers do not share a response", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, init: RequestInit) => {
            const headers = new Headers(init.headers);
            return Response.json(headers.get("Accept-Language"));
        },
    );
    const read = (language: string) =>
        client.request("/a", {
            headers: new Headers({ "Accept-Language": language }),
        });
    assert.deepEqual(await Promise.all([read("fr"), read("en")]), ["fr", "en"]);
    assert.equal(fetch.mock.callCount(), 2);
});

test("a blank token cannot replace credentials or trigger an authenticated retry", async (t) => {
    const client = setup(t);
    const fetch = t.mock.method(globalThis, "fetch", async (input: unknown) =>
        String(input).endsWith("/refresh")
            ? Response.json({ token: "  " })
            : marked(),
    );
    await assert.rejects(client.get("/a"), { status: 401 });
    assert.equal(client.getToken(), "first");
    assert.equal(fetch.mock.callCount(), 2);
});

test("a retry belongs to the session that started the write", async (t) => {
    const client = setup(t);
    let sentByNextUser = 0;
    t.mock.method(
        globalThis,
        "fetch",
        async (input: unknown, init: RequestInit) => {
            if (String(input).endsWith("/refresh"))
                return Response.json({ token: "rotated" });
            if (client.getToken() === "first") return marked();
            if (
                new Headers(init.headers).get("Authorization") ===
                "Bearer second"
            )
                sentByNextUser++;
            return Response.json({ saved: true });
        },
    );
    // Exercise the turns between publishing a rotation and dispatching its retry.
    for (let delay = 0; delay <= 12; delay++) {
        client.setToken("first");
        const completion = client.post("/a", { fixture: true }).then(
            () => "saved",
            (error: unknown) => error,
        );
        for (let step = 0; step < 160 && client.getToken() === "first"; step++)
            await Promise.resolve();
        assert.equal(client.getToken(), "rotated");
        for (let step = 0; step < delay; step++) await Promise.resolve();
        client.setToken("second");
        const result = await completion;
        assert.ok(result === "saved" || result instanceof Error);
    }
    assert.equal(sentByNextUser, 0);
});

test("an interrupted HTTP failure keeps status and retry guidance", async (t) => {
    const client = setup(t);
    const interrupted = () =>
        new ReadableStream<Uint8Array>({
            start(controller) {
                controller.error(new Error("disconnected"));
            },
        });
    let status = 503;
    t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(interrupted(), {
                status,
                headers: { "Retry-After": "3" },
            }),
    );
    await assert.rejects(client.get("/a"), { status: 503, retryAfterMs: 3000 });
    status = 429;
    await assert.rejects(client.get("/a"), { status: 429, retryAfterMs: 3000 });
    status = 200;
    await assert.rejects(client.get("/a"), /disconnected/);
    assert.equal(client.getToken(), "first");
});

test("recovered requests do not log transient authentication failures", async (t) => {
    const client = setup(t);
    const log = t.mock.method(console, "error", () => undefined);
    t.mock.method(globalThis, "fetch", async (input: unknown) => {
        if (String(input).endsWith("/refresh"))
            return Response.json({ token: "next" });
        return client.getToken() === "first"
            ? marked()
            : Response.json({ ok: true });
    });
    assert.deepEqual(await client.get("/a"), { ok: true });
    assert.equal(log.mock.callCount(), 0);
});

test("an exhausted marked failure logs one final outcome and attempt count", async (t) => {
    const client = setup(t);
    const log = t.mock.method(console, "error", () => undefined);
    t.mock.method(globalThis, "fetch", async (input: unknown) =>
        String(input).endsWith("/refresh")
            ? Response.json({ token: "next" })
            : marked(),
    );
    await assert.rejects(client.get("/a"), { status: 401 });
    assert.equal(log.mock.callCount(), 1);
    assert.deepEqual(log.mock.calls[0].arguments.at(-1), {
        status: 401,
        attempts: 3,
    });
});

test("read retry delay is staggered within the existing maximum", async (t) => {
    const client = setup(t);
    t.mock.method(Math, "random", () => 0);
    const fetch = t.mock.method(globalThis, "fetch", async () => {
        throw Object.assign(new Error("transient"), { status: 408 });
    });
    const read = client.get("/a");
    await flush();
    t.mock.timers.tick(174);
    await flush();
    assert.equal(fetch.mock.callCount(), 1);
    const failure = settled(read);
    t.mock.timers.tick(1);
    assert.match((await failure).message, /transient/);
    assert.equal(fetch.mock.callCount(), 2);
});

test("a malformed refresh pair leaves the active credentials intact", async (t) => {
    const client = setup(t);
    t.mock.method(globalThis, "fetch", async (input: unknown) =>
        String(input).endsWith("/refresh")
            ? Response.json({ token: "replacement", refreshToken: 123 })
            : marked(),
    );
    await assert.rejects(client.get("/a"), { status: 401 });
    assert.equal(client.getToken(), "first");
});

test("a cache-bypassing GET takes its own path while an ordinary read runs", async (t) => {
    const client = setup(t);
    t.mock.method(
        globalThis,
        "fetch",
        async (_input: unknown, init: RequestInit) =>
            Response.json(init.cache ?? "default"),
    );
    const first = client.get("/a");
    const fresh = client.request("/a", { cache: "no-store" });
    assert.deepEqual(await Promise.all([first, fresh]), [
        "default",
        "no-store",
    ]);
});
