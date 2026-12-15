import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import { normalizeApiBaseUrlInput } from "./api-base-url";
import { resolveProxyTimeoutMs, upstreamTimeout } from "../proxyTimeout";

/** Shared first-byte policy for the custom server and Next route handler. */
export { resolveProxyTimeoutMs };

const getEnv = (): Record<string, string | undefined> => {
    return (
        (
            globalThis as {
                process?: { env?: Record<string, string | undefined> };
            }
        ).process?.env ?? {}
    );
};

const getBackendUrl = (): string => {
    const env = getEnv();
    return (
        normalizeApiBaseUrlInput(env?.BACKEND_URL) ?? "http://127.0.0.1:3006"
    );
};

const isProxyDebugEnabled = (): boolean => {
    const env = getEnv();
    return env.NODE_ENV === "development" || env.PROXY_DEBUG_ERRORS === "true";
};

const LOG_SUPPRESSION_WINDOW_MS = 30_000;
const lastProxyLogByKey = new Map<string, number>();

const logProxyError = (
    key: "timeout" | "network" | "stream-close",
    summary: string,
): void => {
    // Never retain request paths or raw errors, even in debug mode.
    if (!isProxyDebugEnabled()) {
        const now = Date.now();
        const previous = lastProxyLogByKey.get(key);
        if (
            previous !== undefined &&
            now - previous < LOG_SUPPRESSION_WINDOW_MS
        )
            return;
        lastProxyLogByKey.set(key, now);
    }
    sharedFrontendLogger.child("apiProxy").error(summary);
};

type TransferEnd = "complete" | "cancel" | "failure" | "abort";

function forwardBody(
    source: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    onEnd?: (outcome: TransferEnd) => void,
): ReadableStream<Uint8Array> {
    const reader = source.getReader();
    let ended = false;
    let controller: ReadableStreamDefaultController<Uint8Array>;

    function finish(outcome: TransferEnd) {
        if (ended) return;
        ended = true;
        signal.removeEventListener("abort", abort);
        if (outcome === "cancel" || outcome === "abort") {
            void reader
                .cancel()
                .catch(() =>
                    logProxyError("stream-close", "Stream cancellation failed"),
                );
        }
        reader.releaseLock();
        onEnd?.(outcome);
    }
    function abort() {
        if (ended) return;
        controller.error(new DOMException("Transfer cancelled", "AbortError"));
        finish("abort");
    }
    return new ReadableStream<Uint8Array>(
        {
            start(output) {
                controller = output;
                if (signal.aborted) abort();
                else signal.addEventListener("abort", abort, { once: true });
            },
            async pull(output) {
                try {
                    const part = await reader.read();
                    if (ended) return;
                    if (!part.done) {
                        output.enqueue(part.value);
                        return;
                    }
                    output.close();
                    finish("complete");
                } catch {
                    if (ended) return;
                    logProxyError("stream-close", "Proxy transfer interrupted");
                    output.error(new Error("Proxy transfer interrupted"));
                    finish("failure");
                }
            },
            cancel() {
                finish("cancel");
            },
        },
        { highWaterMark: 0 },
    );
}

function startProxy(caller: AbortSignal, timeoutMs: number) {
    const backend = new AbortController();
    const upload = new AbortController();
    let timedOut = false;
    const abort = () => backend.abort();
    const timer = setTimeout(() => {
        timedOut = true;
        abort();
    }, timeoutMs);
    if (caller.aborted) abort();
    else caller.addEventListener("abort", abort, { once: true });
    return {
        signal: backend.signal,
        upload: upload.signal,
        timedOut: () => timedOut,
        receivedHeaders: () => clearTimeout(timer),
        finish(outcome: TransferEnd) {
            clearTimeout(timer);
            caller.removeEventListener("abort", abort);
            upload.abort();
            if (outcome === "failure" || outcome === "cancel") abort();
        },
    };
}

type ProxyLifetime = ReturnType<typeof startProxy>;

const buildTargetUrl = (request: Request, targetPath: string): string => {
    const base = getBackendUrl();
    const normalizedPath = targetPath.replace(/^\/+/, "");
    const url = new URL(`${base}/${normalizedPath}`);
    url.search = new URL(request.url).search;
    return url.toString();
};

const buildProxyHeaders = (request: Request, source: Headers): Headers => {
    const headers = new Headers(source);
    headers.delete("host");
    // Fetch sets the transfer framing for the new hop.
    headers.delete("transfer-encoding");
    // Node has already responded to the client's 100 Continue request.
    headers.delete("expect");

    const host = request.headers.get("host");
    if (host) {
        headers.set("x-forwarded-host", host);
    }
    headers.set(
        "x-forwarded-proto",
        new URL(request.url).protocol.replace(":", ""),
    );

    const forwardedFor = request.headers.get("x-forwarded-for");
    const realIp = request.headers.get("x-real-ip");
    if (!forwardedFor && realIp) {
        headers.set("x-forwarded-for", realIp);
    }

    return headers;
};

function backendOptions(
    request: Request,
    method: string,
    headers: Headers,
    lifetime: ProxyLifetime,
) {
    const init: RequestInit & { duplex?: "half" } = {
        method,
        headers: buildProxyHeaders(request, headers),
        redirect: "manual",
        signal: lifetime.signal,
        cache: "no-store",
    };
    if (method !== "GET" && method !== "HEAD" && request.body) {
        init.body = forwardBody(request.body, lifetime.upload);
        // Node fetch requires duplex for a streaming request body.
        init.duplex = "half";
    }
    return init;
}

function proxyResponse(upstream: Response, lifetime: ProxyLifetime) {
    const headers = new Headers(upstream.headers);
    // Undici decodes compressed bodies. Forwarding the old framing or encoded
    // length could cause a second decode or a truncated response.
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.delete("transfer-encoding");
    const response = upstream.body
        ? forwardBody(upstream.body, lifetime.signal, lifetime.finish)
        : null;
    if (!response) lifetime.finish("complete");
    return new Response(response, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
    });
}

function proxyFailure(
    timeoutMs: number,
    timedOut: boolean,
    disconnected: boolean,
): Response {
    if (timedOut) {
        logProxyError("timeout", `Upstream timeout (${timeoutMs}ms, 504)`);
        return Response.json(upstreamTimeout, { status: 504 });
    }
    if (!disconnected) logProxyError("network", "Upstream unavailable (503)");
    return Response.json(
        {
            error: "Backend service unavailable",
            code: "UPSTREAM_UNAVAILABLE",
            description: "The frontend could not reach the backend service.",
        },
        { status: 503 },
    );
}

/** Stream the Next route-handler fallback with a header deadline and lifetime cancellation. */
export const proxyRequest = async (
    request: Request,
    targetPath: string,
    method = request.method,
    headers = request.headers,
): Promise<Response> => {
    const timeoutMs = resolveProxyTimeoutMs(targetPath);
    const lifetime = startProxy(request.signal, timeoutMs);
    try {
        lifetime.signal.throwIfAborted();
        const target = buildTargetUrl(request, targetPath);
        const init = backendOptions(request, method, headers, lifetime);
        const upstream = await fetch(target, init);
        lifetime.receivedHeaders();
        if (lifetime.signal.aborted) {
            void upstream.body
                ?.cancel()
                .catch(() =>
                    logProxyError(
                        "stream-close",
                        "Late response cancellation failed",
                    ),
                );
            lifetime.signal.throwIfAborted();
        }
        return proxyResponse(upstream, lifetime);
    } catch {
        lifetime.finish("failure");
        return proxyFailure(
            timeoutMs,
            lifetime.timedOut(),
            request.signal.aborted,
        );
    }
};
