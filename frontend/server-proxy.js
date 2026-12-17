/* eslint-disable @typescript-eslint/no-require-imports */
const { createProxyMiddleware } = require("http-proxy-middleware");

const { resolveProxyTimeoutMs, upstreamTimeout } = require("./proxyTimeout");

/** @typedef {{ child: (scope: string) => { error: (message: string, fields: Record<string, string | number>) => void } }} ProxyLogger */

function getRequestPathname(reqUrl) {
    try {
        return new URL(reqUrl || "/", "http://localhost").pathname;
    } catch {
        return "";
    }
}

function handleFirstByteTimeout(proxyReq, res, logger, timeoutMs) {
    logger.error("Upstream timeout", {
        status: 504,
        code: upstreamTimeout.code,
        timeoutMs,
    });
    if (
        res &&
        typeof res.writeHead === "function" &&
        !res.headersSent &&
        !res.writableEnded &&
        !res.destroyed
    ) {
        res.writeHead(504, { "Content-Type": "application/json" });
        res.end(JSON.stringify(upstreamTimeout));
    }
    proxyReq.destroy();
}

/**
 * Build an http-proxy-middleware `on.proxyReq` handler that enforces a
 * time-to-first-byte timeout: if the backend has not started responding
 * within the resolved budget, the client gets the structured 504
 * UPSTREAM_TIMEOUT JSON contract and the upstream request is aborted.
 * Once the upstream response starts, the timer is cancelled so streaming
 * responses are never cut off by this budget.
 *
 * @param {{ name: string, logger: ProxyLogger, env?: Record<string, string | undefined> }} config
 * @returns {(proxyReq: import("http").ClientRequest, req: { method?: string, url?: string }, res: import("http").ServerResponse) => void}
 */
function createFirstByteTimeoutProxyReqHandler({ name, logger, env }) {
    const log = logger.child(name);
    return (proxyReq, req, res) => {
        const timeoutMs = resolveProxyTimeoutMs(
            getRequestPathname(req?.url),
            env ?? process.env,
        );

        const clear = () => {
            clearTimeout(timer);
            proxyReq.removeListener("response", clear);
            proxyReq.removeListener("error", clear);
            proxyReq.removeListener("close", clear);
            res?.removeListener?.("close", clear);
        };
        const timer = setTimeout(() => {
            clear();
            handleFirstByteTimeout(proxyReq, res, log, timeoutMs);
        }, timeoutMs);
        timer.unref?.();

        // httpxy destroys both upstream halves on a premature client close.
        // This handler owns only its timer and temporary listeners.
        proxyReq.once("response", clear);
        proxyReq.once("error", clear);
        proxyReq.once("close", clear);
        res?.on("close", clear);
    };
}

/**
 * Return the short system code of an upstream failure, or "unknown".
 *
 * @param {unknown} err
 * @returns {string}
 */
function upstreamErrorCode(err) {
    const code = err && typeof err === "object" ? err.code : undefined;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)
        ? code
        : "unknown";
}

/**
 * Build an http-proxy-middleware (v3+) error handler that preserves
 * the structured 503 JSON error contract ({ error, code }) used by all
 * backend proxies in server.js.
 *
 * v3 removed the v2 `onError` option, so handlers must be registered
 * via `on.error`; when a custom handler is registered, hpm also skips
 * its default error response (still true in v4, which swapped the
 * underlying proxy from http-proxy to httpxy). WebSocket upgrade
 * failures hand the handler a raw socket instead of a ServerResponse,
 * so socket-like targets are destroyed rather than written to.
 *
 * @param {{ name: string, logger: ProxyLogger, errorMessage: string, errorCode: string }} config
 * @returns {(err: unknown, req: { method?: string, url?: string }, res: unknown) => void}
 */
function createProxyErrorHandler({ name, logger, errorMessage, errorCode }) {
    const log = logger.child(name);
    return (err, _req, res) => {
        // Both paths and upstream error messages can carry share credentials.
        // A system code such as ECONNREFUSED cannot.
        if (res && typeof res.writeHead === "function") {
            if (!res.headersSent && !res.writableEnded) {
                log.error("Upstream unavailable", {
                    status: 503,
                    code: errorCode,
                    reason: upstreamErrorCode(err),
                });
                res.writeHead(503, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        error: errorMessage,
                        code: errorCode,
                    }),
                );
            }
            return;
        }

        if (res && typeof res.destroy === "function") {
            res.destroy();
        }
    };
}

/**
 * Build the shared http-proxy-middleware options for a backend proxy
 * (target, forwarding headers, timeouts, structured error handler).
 *
 * When `firstByteTimeout` is set, requests also get a per-path
 * time-to-first-byte budget (see {@link resolveProxyTimeoutMs}) answered
 * with the 504 UPSTREAM_TIMEOUT contract, and the socket timeouts are
 * widened so a configured budget larger than 120s can actually elapse.
 * Only the upstream proxy request gets this timeout: httpxy attaches a new
 * listener whenever its downstream `timeout` option is used, which accumulates
 * listeners on keep-alive client sockets.
 *
 * @param {{ name: string, target: string, ws?: boolean, logger: ProxyLogger, errorMessage: string, errorCode: string, firstByteTimeout?: boolean, env?: Record<string, string | undefined> }} config
 * @returns {import("http-proxy-middleware").Options}
 */
function buildBackendProxyOptions({
    name,
    target,
    ws = false,
    logger,
    errorMessage,
    errorCode,
    firstByteTimeout = false,
    env,
}) {
    const activeEnv = env ?? process.env;
    const socketTimeoutMs = firstByteTimeout
        ? Math.max(
              120000,
              resolveProxyTimeoutMs("/api/", activeEnv),
              resolveProxyTimeoutMs("/api/import/preview", activeEnv),
              resolveProxyTimeoutMs("/api/restore/uploads", activeEnv),
          )
        : 120000;

    const on = {
        error: createProxyErrorHandler({
            name,
            logger,
            errorMessage,
            errorCode,
        }),
    };
    if (firstByteTimeout) {
        // Node sends 100 Continue before dispatching a request. Repeating
        // the handshake upstream also makes httpxy skip the proxyReq event.
        on.start = (req) => {
            delete req.headers.expect;
        };
        on.proxyReq = createFirstByteTimeoutProxyReqHandler({
            name,
            logger,
            env,
        });
    }

    return {
        target,
        changeOrigin: true,
        ws: Boolean(ws),
        xfwd: true,
        proxyTimeout: socketTimeoutMs,
        on,
    };
}

/**
 * Create a backend proxy middleware (with `.upgrade` for websocket
 * proxies) that streams requests to the backend and answers with the
 * structured 503 JSON contract when the backend is unreachable.
 *
 * @param {{ name: string, target: string, ws?: boolean, logger: ProxyLogger, errorMessage: string, errorCode: string, firstByteTimeout?: boolean, env?: Record<string, string | undefined> }} config
 * @returns {import("http-proxy-middleware").RequestHandler}
 */
function createBackendProxy(config) {
    return createProxyMiddleware(buildBackendProxyOptions(config));
}

module.exports = {
    createProxyErrorHandler,
    createFirstByteTimeoutProxyReqHandler,
    resolveProxyTimeoutMs,
    buildBackendProxyOptions,
    createBackendProxy,
};
