// The frontend proxies share this policy. The custom Node server runs without
// a TypeScript loader, so the module must be usable directly from CommonJS.
const DEFAULT_TIMEOUT_MS = 20_000;
const PREVIEW_TIMEOUT_MS = 90_000;
const RESTORE_TIMEOUT_MS = 120_000;
const BULK_TIMEOUT_MS = 90_000;

/** Structured timeout payload for both proxy entry points. */
const upstreamTimeout = Object.freeze({
    error: "Upstream request timed out",
    code: "UPSTREAM_TIMEOUT",
    description:
        "The frontend could not get a response from the backend in time.",
});

function timeoutValue(value) {
    const ms = Number(value);
    return Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : null;
}

function matches(path, prefix) {
    return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Resolve the budget through backend response headers. Accept both the
 * complete API path and a mount-relative path. Match whole path segments.
 * @param {string} pathname
 * @param {Record<string,string|undefined>} [env]
 * @returns {number}
 */
function resolveProxyTimeoutMs(pathname, env = process.env) {
    const path = pathname
        .split(/[?#]/, 1)[0]
        .replace(/^\/+/, "")
        .toLowerCase()
        .replace(/^api\//, "");
    const ordinary =
        timeoutValue(env.PROXY_REQUEST_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS;
    if (matches(path, "restore/uploads"))
        return Math.max(ordinary, RESTORE_TIMEOUT_MS);
    if (matches(path, "requests/bulk"))
        return Math.max(ordinary, BULK_TIMEOUT_MS);
    if (
        matches(path, "import/preview") ||
        matches(path, "import/m3u/preview")
    ) {
        return (
            timeoutValue(env.PROXY_IMPORT_PREVIEW_TIMEOUT_MS) ??
            Math.max(ordinary, PREVIEW_TIMEOUT_MS)
        );
    }
    return ordinary;
}

module.exports = { resolveProxyTimeoutMs, upstreamTimeout };
