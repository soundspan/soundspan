const SOCKET_CODES = ["ECONNRESET", "EPIPE", "ETIMEDOUT"] as const;
const DIAGNOSTIC_CODES = [
    ...SOCKET_CODES,
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
] as const;

/**
 * Preserve the worker message checks for considering a retry.
 * A socket code alone does not establish whether a command ran.
 */
export function redisConnectionFailure(error: unknown) {
    if (typeof error !== "string" && !(error instanceof Error)) return null;
    if (typeof error !== "string") {
        if (error.name === "AbortError" || error.name === "ReplyError")
            return null;
    }
    const message = typeof error === "string" ? error : error.message;
    if (typeof message !== "string") return null;
    if (
        message.includes("Connection is closed") ||
        message.includes("Connection is in closing state")
    )
        return "closed" as const;
    return SOCKET_CODES.find((code) => message.includes(code)) ?? null;
}

const clientErrors = new Set([
    "SocketClosedUnexpectedlyError",
    "ConnectionTimeoutError",
    "SocketTimeoutError",
    "ClientClosedError",
    "ClientOfflineError",
    "DisconnectsClientError",
    "ReconnectStrategyError",
    "MaxRetriesPerRequestError",
]);

/** Report a fixed Redis diagnostic category without exposing addresses or commands. */
export function redisFailureReason(error: unknown) {
    if (error instanceof Error && "code" in error) {
        const code = DIAGNOSTIC_CODES.find((value) => value === error.code);
        if (code) return code;
    }
    const connection = redisConnectionFailure(error);
    if (connection) return connection;
    const message = error instanceof Error ? error.message : error;
    const reply =
        typeof message === "string"
            ? /^[A-Z]{2,20}(?=\s|$)/.exec(message)?.[0]
            : undefined;
    if (reply) return reply;
    const name = error instanceof Error ? error.constructor?.name : undefined;
    return name && clientErrors.has(name) ? name : "unknown";
}
