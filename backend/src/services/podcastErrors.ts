import { logger } from "../utils/logger";
import { transportCode } from "../utils/transportCode";
import { errorStackFrames } from "../utils/errorStack";
import { prismaErrorSummary } from "../utils/prismaErrors";
// Only application-owned messages may cross the feed boundary.
type FeedFailure =
    | "Too many redirects"
    | "Redirect without a Location header"
    | "Invalid or private feed redirect target"
    | "Invalid or private feed URL"
    | "Podcast feed exceeds maximum size"
    | "Podcast feed exceeds maximum episode count"
    | "Feed response body is not readable"
    | "Feed response was aborted"
    | "request timed out"
    | "invalid feed XML"
    | `request failed: ${string}`
    | "Unknown feed error"
    | `Status code ${number}`;

/** Feed errors contain only application-owned diagnostic text. */
export class RSSFeedError extends Error {
    constructor(reason: FeedFailure) {
        super(`Failed to parse podcast feed: ${reason}`);
        this.name = "RSSFeedError";
    }
}

/** Fixed application failures safe for podcast diagnostics. */
export class PodcastMediaError extends Error {
    constructor(
        message:
            | "Inconsistent episode range"
            | "Episode stream ended before playback"
            | "Upstream audio source not allowed"
            | "Invalid subscription count"
            | "Missing podcast subscription details"
            | "Invalid stored podcast",
    ) {
        super(message);
        this.name = "PodcastMediaError";
    }
}

const safeNames = new Set([
    "TypeError",
    "SyntaxError",
    "RangeError",
    "AbortError",
    "TimeoutError",
    "ZodError",
]);

function responseStatus(error: unknown) {
    if (!error || typeof error !== "object" || !("response" in error))
        return undefined;
    const response = error.response;
    if (!response || typeof response !== "object" || !("status" in response))
        return undefined;
    const status = response.status;
    return typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 100 &&
        status <= 599
        ? status
        : undefined;
}

/** Keep curated failures intact. Provider messages and stack headers can include signed URLs. */
export function podcastError(error: unknown) {
    if (
        error instanceof RSSFeedError ||
        error instanceof PodcastMediaError ||
        prismaErrorSummary(error)
    )
        return error;
    const code = transportCode(error);
    const safe = new Error(code ?? "Podcast operation failed");
    safe.stack =
        error instanceof Error
            ? errorStackFrames(error.stack, error)
            : undefined;
    if (error && typeof error === "object" && "name" in error) {
        const { name } = error;
        if (typeof name === "string" && safeNames.has(name)) safe.name = name;
    }
    const status = responseStatus(error);
    if (status === undefined) return safe;
    // Logger normalizes Error instances to name, message and stack only.
    return {
        name: safe.name,
        message: safe.message,
        stack: safe.stack,
        status,
    };
}

/** Log route failures with the operation scope and sanitized cause. */
export const podcastFailures = {
    subscription(cause: unknown) {
        logger
            .child("PodcastSubscription")
            .error("Podcast subscription failed", {
                error: podcastError(cause),
            });
    },
    refresh(podcastId: string, cause: unknown) {
        logger.child("PodcastRefresh").error("Podcast refresh failed", {
            podcastId,
            error: podcastError(cause),
        });
    },
};
