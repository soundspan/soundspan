import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { NextRequest } from "next/server";

type ProxyModule = {
    proxy: typeof import("../../proxy").proxy;
    config: { matcher: string[] };
};

async function loadProxyModule(): Promise<ProxyModule> {
    const mod = await import("../../proxy");
    return { proxy: mod.proxy, config: mod.config };
}

function request(pathname: string) {
    const url = `https://soundspan.test${pathname}`;
    return new NextRequest(url);
}

test("proxy keeps /api/* routes as passthrough responses", async () => {
    const { proxy } = await loadProxyModule();
    const response = proxy(request("/api/docs/"));

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
});

test("proxy strips trailing slash for non-api routes with 308 redirect", async () => {
    const { proxy } = await loadProxyModule();
    const response = proxy(request("/explore/tidal-mix/abc/"));

    assert.equal(response.status, 308);
    assert.equal(
        response.headers.get("location"),
        "https://soundspan.test/explore/tidal-mix/abc",
    );
});

test("proxy preserves query params while stripping trailing slash", async () => {
    const { proxy } = await loadProxyModule();
    const response = proxy(request("/search/?q=tidal&tab=library"));

    assert.equal(response.status, 308);
    assert.equal(
        response.headers.get("location"),
        "https://soundspan.test/search?q=tidal&tab=library",
    );
});

test("proxy leaves root path unchanged", async () => {
    const { proxy } = await loadProxyModule();
    const response = proxy(request("/"));

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
});

test("proxy keeps /api boundary paths and redirects similarly named non-api paths", async () => {
    const { proxy } = await loadProxyModule();

    const apiBoundary = proxy(request("/api"));
    assert.equal(apiBoundary.status, 200);
    assert.equal(apiBoundary.headers.get("location"), null);

    const apiLikePath = proxy(request("/apiish/"));
    assert.equal(apiLikePath.status, 308);
    assert.equal(
        apiLikePath.headers.get("location"),
        "https://soundspan.test/apiish",
    );
});

test("Next sends API bodies directly to the route and still guards documents", async (t) => {
    // The Next matcher harness expects the server bootstrap's async context.
    const key = "AsyncLocalStorage";
    if (!(key in globalThis)) {
        Object.defineProperty(globalThis, key, {
            configurable: true,
            value: AsyncLocalStorage,
        });
        t.after(() => {
            Reflect.deleteProperty(globalThis, key);
        });
    }
    const { unstable_doesMiddlewareMatch } =
        await import("next/experimental/testing/server");
    const { config } = await loadProxyModule();
    const matches = (url: string) =>
        unstable_doesMiddlewareMatch({ config, url });
    for (const url of [
        "/api/restore/uploads/a",
        "/api/docs/",
        "/api/import/preview",
        "/assets/a",
        "/_next/image",
        "/_next/static/a",
        "/favicon.ico",
    ]) {
        assert.equal(matches(url), false, url);
    }
    for (const url of [
        "/",
        "/login",
        "/share/abc",
        "/api",
        "/api/",
        "/apiish/",
    ]) {
        assert.equal(matches(url), true, url);
    }
});
