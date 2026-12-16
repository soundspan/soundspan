import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";
import { getHttpErrorStatus } from "./response";

type Read = "search" | "searchBatch" | "streamInfo";
type Transport = {
    signal: AbortSignal;
    timeout: number;
    maxRedirects: 0;
    allowAbsoluteUrls: false;
};

const MAX_ATTEMPTS = 4;
// Preserve the existing four attempt timeouts and the longest normal waits
// (one, two and four seconds with up to 25% jitter).
const MAX_BACKOFF_MS = (1000 + 2000 + 4000) * 1.25;

function errorStatus(status: number | undefined) {
    if (
        status === undefined ||
        !Number.isInteger(status) ||
        status < 400 ||
        status > 599
    )
        return undefined;
    return status;
}

/** A terminal response for this read and any related matching fallbacks. */
export class YouTubeReadStopped extends Error {
    constructor(status?: number) {
        super("YouTube Music lookup stopped");
        this.name = "YouTubeReadStopped";
        const code = errorStatus(status);
        if (code !== undefined) this.response = { status: code };
    }
    readonly response?: { status: number };
}

function guidance(error: unknown, now: number): number | null {
    const response = asPlainObject(asPlainObject(error).response);
    const value = asPlainObject(response.headers)["retry-after"];
    if (typeof value !== "string" && typeof value !== "number") return null;
    const text = String(value).trim();
    // RFC 9110 section 10.2.3. Oversized delays exhaust the budget, even
    // when converting seconds to milliseconds would overflow a JS timer.
    if (/^\d+$/.test(text)) return Number(text) * 1000;
    if (!/^[A-Za-z]{3,9}[, ]/.test(text) || !text.includes(":")) return null;
    const date = Date.parse(text);
    return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function transient(error: unknown, status: number | undefined) {
    if (status !== undefined)
        return status === 429 || (status >= 500 && status < 600);
    const code = asPlainObject(error).code;
    return code === "ETIMEDOUT" || code === "ECONNRESET";
}

function wait(delay: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, delay);
        signal.addEventListener("abort", stop, { once: true });
    });
}

interface ReadBudget {
    operation: Read;
    signal: AbortSignal;
    end: number;
    timeout: number;
}

function remaining(budget: ReadBudget) {
    budget.signal.throwIfAborted();
    const ms = Math.ceil(budget.end - performance.now());
    if (ms <= 0) throw new YouTubeReadStopped(504);
    return ms;
}

async function retry(budget: ReadBudget, attempt: number, error: unknown) {
    const left = remaining(budget);
    const status = errorStatus(getHttpErrorStatus(error));
    if (!transient(error, status)) {
        if (status === undefined || status === 401 || status === 403)
            throw new YouTubeReadStopped(status);
        throw Object.assign(new Error("YouTube Music read failed"), {
            response: { status },
        });
    }
    // A new search tier must not bypass a provider pause or an exhausted budget.
    if (attempt >= MAX_ATTEMPTS) throw new YouTubeReadStopped(status);
    const delayMs =
        guidance(error, Date.now()) ||
        Math.round(1000 * 2 ** (attempt - 1) * (0.75 + 0.5 * Math.random()));
    if (delayMs >= left) throw new YouTubeReadStopped(status);
    logger.child("YouTubeMusic").warn("Retrying sidecar read", {
        operation: budget.operation,
        status,
        attempt,
        delayMs,
    });
    await wait(delayMs, budget.signal);
}

async function attempts<T>(
    budget: ReadBudget,
    read: (options: Transport) => Promise<T>,
): Promise<T> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const timeout = Math.min(budget.timeout, remaining(budget));
        try {
            const result = await read({
                signal: budget.signal,
                timeout,
                allowAbsoluteUrls: false,
                maxRedirects: 0,
            });
            remaining(budget);
            return result;
        } catch (error) {
            await retry(budget, attempt, error);
        }
    }
    throw new YouTubeReadStopped();
}

/** Retry only read-only YouTube Music operations. Share one deadline across transport and backoff. */
export async function readYouTubeWithRetry<T>(
    operation: Read,
    read: (options: Transport) => Promise<T>,
    caller?: AbortSignal,
): Promise<T> {
    caller?.throwIfAborted();
    const timeout = operation === "searchBatch" ? 60_000 : 30_000;
    const total = MAX_ATTEMPTS * timeout + MAX_BACKOFF_MS;
    const controller = new AbortController();
    const signal = caller
        ? AbortSignal.any([controller.signal, caller])
        : controller.signal;
    const end = performance.now() + total;
    const timer = setTimeout(
        () => controller.abort(new YouTubeReadStopped(504)),
        total,
    );
    try {
        return await attempts({ operation, signal, end, timeout }, read);
    } finally {
        clearTimeout(timer);
    }
}
