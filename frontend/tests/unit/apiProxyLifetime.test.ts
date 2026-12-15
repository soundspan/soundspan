import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import http, { type ClientRequest, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { proxyRequest, resolveProxyTimeoutMs } from "../../lib/apiProxy";
import {
    createBackendProxy,
    createFirstByteTimeoutProxyReqHandler,
    resolveProxyTimeoutMs as serverTimeout,
} from "../../server-proxy";

const origin = "http://frontend.test/api/";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

for (const [name, timeout] of [
    ["custom server", serverTimeout],
    ["route handler", resolveProxyTimeoutMs],
] as const) {
    test(`${name} gives both preview families the configured first-byte budget`, () => {
        const env = {
            PROXY_REQUEST_TIMEOUT_MS: "11000",
            PROXY_IMPORT_PREVIEW_TIMEOUT_MS: "68000",
        };
        for (const path of [
            "api/import/preview",
            "/api/import/preview/jobs/1",
            "/import/preview/",
            "/API/IMPORT/M3U/PREVIEW",
            "api/import/m3u/preview/1",
            "/import/m3u/preview?param=1",
        ]) {
            assert.equal(timeout(path, env), 68000, path);
            assert.equal(timeout(path, {}), 90000, path);
        }
        for (const path of [
            "api/import/previews",
            "/api/import/m3u/previews",
            "api/import/jobs",
            "/api/playlists/1/pending/2/preview",
        ]) {
            assert.equal(timeout(path, env), 11000, path);
        }
    });

    test(`${name} ignores unusable timer values before creating a timeout`, () => {
        for (const value of [
            "0.5",
            "1.75",
            "2147483648",
            "Infinity",
            "0",
            "-1",
        ]) {
            const env = {
                PROXY_REQUEST_TIMEOUT_MS: value,
                PROXY_IMPORT_PREVIEW_TIMEOUT_MS: value,
            };
            assert.equal(timeout("/api/a", env), 20000, value);
            assert.equal(timeout("/api/import/preview", env), 90000, value);
        }
    });
}

function activeStream() {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>(
        {
            start(controller) {
                output = controller;
            },
            cancel() {
                cancelled++;
            },
        },
        { highWaterMark: 0 },
    );
    return { body, output, cancels: () => cancelled };
}

function mockResponse(t: TestContext, response: Response) {
    let signal: AbortSignal | undefined;
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, options: RequestInit) => {
            signal = options.signal ?? undefined;
            return response;
        },
    );
    return () => signal?.aborted;
}

function pendingBackend(t: TestContext) {
    return t.mock.method(
        globalThis,
        "fetch",
        (_url: unknown, init: RequestInit) => {
            return new Promise<Response>((_, reject) => {
                if (init.signal?.aborted) reject(init.signal.reason);
                else
                    init.signal?.addEventListener(
                        "abort",
                        () => reject(init.signal?.reason),
                        { once: true },
                    );
            });
        },
    );
}

function listenerCount(request: Request) {
    return getEventListeners(request.signal, "abort").length;
}

test("response headers end the initial timer and client abort still stops a stalled body", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stop = new AbortController();
    const request = new Request(origin + "audio", { signal: stop.signal });
    const stream = activeStream();
    const upstreamAborted = mockResponse(t, new Response(stream.body));
    const result = await proxyRequest(request, "api/audio");
    assert.equal(result.status, 200);
    t.mock.timers.tick(600_000);
    assert.equal(upstreamAborted(), false);
    stop.abort();
    await flush();
    assert.equal(upstreamAborted(), true);
    assert.equal(stream.cancels(), 1);
    assert.equal(listenerCount(request), 0);
    assert.equal(stream.body.locked, false);
});

test("normal playback outlives the header budget and releases the upstream reader", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const request = new Request(origin + "stream", {
        headers: { Range: "bytes=0-2" },
    });
    const stream = activeStream();
    const upstreamAborted = mockResponse(
        t,
        new Response(stream.body, {
            status: 206,
            headers: { "Content-Range": "bytes 0-2/3" },
        }),
    );
    const result = await proxyRequest(request, "api/stream");
    const audio = result.arrayBuffer();
    stream.output.enqueue(new Uint8Array([1, 2]));
    await flush();
    t.mock.timers.tick(600_000);
    assert.equal(upstreamAborted(), false);
    stream.output.enqueue(new Uint8Array([3]));
    stream.output.close();
    assert.deepEqual([...new Uint8Array(await audio)], [1, 2, 3]);
    assert.equal(result.status, 206);
    assert.equal(result.headers.get("Content-Range"), "bytes 0-2/3");
    assert.equal(listenerCount(request), 0);
    assert.equal(stream.body.locked, false);
});

test("stopping playback cancels exactly once even with a pending read", async (t) => {
    const request = new Request(origin + "audio");
    const stream = activeStream();
    const upstreamAborted = mockResponse(t, new Response(stream.body));
    const result = await proxyRequest(request, "api/audio");
    const reader = result.body!.getReader();
    const pending = reader.read();
    await reader.cancel();
    assert.equal((await pending).done, true);
    reader.releaseLock();
    await flush();
    assert.equal(stream.cancels(), 1);
    assert.equal(stream.body.locked, false);
    assert.equal(upstreamAborted(), true);
    assert.equal(listenerCount(request), 0);
});

test("a failed upstream cannot turn a truncated body into a successful download", async (t) => {
    const request = new Request(origin + "file");
    const stream = activeStream();
    mockResponse(t, new Response(stream.body));
    const result = await proxyRequest(request, "api/file");
    const pending = result.arrayBuffer();
    stream.output.enqueue(new Uint8Array([1]));
    await flush();
    stream.output.error(new Error("socket terminated path-marker"));
    await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /marker/);
        return true;
    });
    assert.equal(stream.body.locked, false);
    assert.equal(listenerCount(request), 0);
});

test("an aborted request does not contact the backend", async (t) => {
    const request = new Request(origin + "a", { signal: AbortSignal.abort() });
    const fetch = pendingBackend(t);
    const result = await proxyRequest(request, "api/a");
    assert.equal(result.status, 503);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(listenerCount(request), 0);
});

test("no response before the header deadline returns the existing 504 contract", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const request = new Request(origin + "a");
    const fetch = pendingBackend(t);
    const result = proxyRequest(request, "api/a");
    t.mock.timers.tick(resolveProxyTimeoutMs("api/a"));
    const response = await result;
    assert.equal(response.status, 504);
    assert.equal((await response.json()).code, "UPSTREAM_TIMEOUT");
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(listenerCount(request), 0);
});

test("empty responses release the caller listener without a body read", async (t) => {
    const request = new Request(origin + "a");
    mockResponse(t, new Response(null, { status: 204 }));
    const result = await proxyRequest(request, "api/a");
    assert.equal(result.status, 204);
    assert.equal(result.body, null);
    assert.equal(listenerCount(request), 0);
});

function upload(body: ReadableStream<Uint8Array>) {
    const init: RequestInit & { duplex: "half" } = {
        method: "PUT",
        body,
        duplex: "half",
        headers: {
            "transfer-encoding": "chunked",
            "content-type": "application/octet-stream",
        },
    };
    return new Request(origin + "a", init);
}

test("the fallback streams the upload and removes inbound transfer framing", async (t) => {
    const stream = activeStream();
    const request = upload(stream.body);
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (_url: unknown, init: RequestInit & { duplex?: string }) => {
            assert.equal(init.duplex, "half");
            assert.equal(
                new Headers(init.headers).has("transfer-encoding"),
                false,
            );
            assert.ok(init.body instanceof ReadableStream);
            assert.deepEqual(
                [
                    ...new Uint8Array(
                        await new Response(init.body).arrayBuffer(),
                    ),
                ],
                [0, 1, 2],
            );
            return new Response(null, { status: 204 });
        },
    );
    const result = proxyRequest(request, "api/a");
    await flush();
    const started = fetch.mock.callCount();
    stream.output.enqueue(new Uint8Array([0, 1, 2]));
    stream.output.close();
    const response = await result;
    assert.equal(started, 1);
    assert.equal(response.status, 204);
    assert.equal(listenerCount(request), 0);
    assert.equal(stream.body.locked, false);
});

test("a stalled upload stops at the first-byte deadline even before the backend reads", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stream = activeStream();
    const request = upload(stream.body);
    pendingBackend(t);
    const pending = proxyRequest(request, "api/a").then(
        (response) => response.status,
    );
    t.mock.timers.tick(resolveProxyTimeoutMs("api/a"));
    assert.equal(
        await Promise.race([pending, flush().then(() => "pending")]),
        504,
    );
    assert.equal(stream.cancels(), 1);
    assert.equal(stream.body.locked, false);
    assert.equal(listenerCount(request), 0);
});

test("the custom proxy removes its temporary listeners when upstream headers arrive", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const handler = createFirstByteTimeoutProxyReqHandler({
        name: "api",
        logger: { child: () => ({ error: () => assert.fail() }) },
        env: {},
    });
    const proxy = new EventEmitter();
    const response = new EventEmitter();
    handler(
        proxy as ClientRequest,
        { url: "/api/audio" },
        response as ServerResponse,
    );
    proxy.emit("response");
    t.mock.timers.tick(600000);
    assert.equal(proxy.listenerCount("response"), 0);
    assert.equal(proxy.listenerCount("error"), 0);
    assert.equal(response.listenerCount("close"), 0);
});

function configureRoute(t: TestContext, enforce: boolean) {
    const original = {
        BACKEND_URL: process.env.BACKEND_URL,
        CSP_ENFORCE: process.env.CSP_ENFORCE,
        CSP_REPORT_URI: process.env.CSP_REPORT_URI,
    };
    t.after(() => {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    process.env.BACKEND_URL = "http://backend.test";
    process.env.CSP_ENFORCE = String(enforce);
    process.env.CSP_REPORT_URI = "/reports";
}

test("the route forwards a fresh policy and preserves the API path without another continue handshake", async (t) => {
    configureRoute(t, false);
    const { PUT } = await import("../../app/api/[...path]/route");
    const paths: string[] = [];
    const sent: Headers[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (target: unknown, init: RequestInit) => {
            const url = new URL(String(target));
            paths.push(url.pathname + url.search);
            sent.push(new Headers(init.headers));
            return new Response(null, {
                status: 204,
                headers: { "Content-Security-Policy": "default-src 'none'" },
            });
        },
    );
    const run = () =>
        PUT(
            new Request(origin + "docs/?a=1", {
                method: "PUT",
                headers: { Expect: "100-continue" },
            }),
            { params: Promise.resolve({ path: ["docs"] }) },
        );
    const first = await run();
    const second = await run();
    assert.deepEqual(paths, ["/api/docs/?a=1", "/api/docs/?a=1"]);
    assert.equal(sent[0].has("expect"), false);
    const report = "Content-Security-Policy-Report-Only";
    const nonce = sent[0].get("x-nonce");
    assert.ok(nonce);
    assert.ok(first.headers.get(report)?.includes(`'nonce-${nonce}'`));
    assert.equal(first.headers.get(report), sent[0].get(report));
    assert.notEqual(second.headers.get(report), first.headers.get(report));
    assert.equal(
        first.headers.get("Content-Security-Policy"),
        "default-src 'none'",
    );
});

test("the route applies enforcing and reporting headers even on upstream failure", async (t) => {
    configureRoute(t, true);
    const { GET } = await import("../../app/api/[...path]/route");
    t.mock.method(globalThis, "fetch", async () => {
        throw new Error("offline");
    });
    const response = await GET(new Request(origin + "a"), {
        params: Promise.resolve({ path: ["a"] }),
    });
    assert.equal(response.status, 503);
    assert.match(
        response.headers.get("Content-Security-Policy") ?? "",
        /report-uri \/reports/,
    );
    assert.equal(
        response.headers.get("Reporting-Endpoints"),
        'csp-endpoint="/reports"',
    );
});

function stalledBackend(t: TestContext) {
    const outgoing = new PassThrough();
    t.after(() => {
        outgoing.destroy();
    });
    t.mock.method(http, "request", (options: http.RequestOptions) => {
        const headers = options.headers;
        assert.ok(headers && "host" in headers);
        process.nextTick(() => outgoing.emit("socket", {}));
        return Object.assign(outgoing, {
            getHeader: (name: string) => headers[name],
            setTimeout: () => outgoing,
        });
    });
    return outgoing;
}

test("the custom server enforces the first-byte budget after Node handles 100 Continue", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const upstream = stalledBackend(t);
    const request = new http.IncomingMessage(new Socket());
    t.after(() => {
        request.destroy();
    });
    request.headers = { host: "frontend.test", expect: "100-continue" };
    request.method = "PUT";
    request.url = "/api/put";
    const response = new ServerResponse(request);
    t.after(() => {
        response.destroy();
    });
    const config = {
        name: "api",
        logger: { child: () => ({ error: () => undefined }) },
        target: "http://backend.test",
        errorCode: "UPSTREAM_UNAVAILABLE",
        errorMessage: "Unavailable",
        firstByteTimeout: true,
        env: { PROXY_REQUEST_TIMEOUT_MS: "4" },
    };
    void createBackendProxy(config)(request, response);
    await flush();
    t.mock.timers.tick(5);
    assert.equal(response.statusCode, 504);
    assert.equal(response.writableEnded, true);
    assert.equal(upstream.destroyed, true);
});
