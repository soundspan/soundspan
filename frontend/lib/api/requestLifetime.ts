// The browser API layer owns JSON deadlines and cancellation. Backup uploads
// share only the HTTP retry delay parser. Media and file streams stay separate.
import { frontendLogger } from "@/lib/logger";

/** One owner for a JSON operation, including retry delays and body reads. */
export interface RequestLifetime {
    signal: AbortSignal;
    check(): void;
}

function timeoutError(timeoutMs: number) {
    return Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), {
        status: 408,
        data: { error: "Request timeout", timeoutMs },
    });
}

function deadline(timeoutMs: number) {
    if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 2_147_483_647
    ) {
        throw new RangeError("Invalid API request timeout");
    }
    const controller = new AbortController();
    const { signal } = controller;
    const end = Date.now() + timeoutMs;
    const expire = () => controller.abort(timeoutError(timeoutMs));
    const check = () => {
        // Background tabs and synchronous parsing can delay the timer callback.
        if (!signal.aborted && Date.now() >= end) expire();
        if (signal.aborted) throw signal.reason;
    };
    return { controller, expire, lifetime: { signal, check } };
}

/** Abort a single caller promptly, even when it is waiting for a shared rotation. */
export async function withRequestDeadline<T>(
    timeoutMs: number,
    caller: AbortSignal | null | undefined,
    work: (lifetime: RequestLifetime) => Promise<T>,
): Promise<T> {
    if (caller?.aborted) throw caller.reason;
    const { controller, expire, lifetime } = deadline(timeoutMs);
    const { signal } = lifetime;
    const forward = () => controller.abort(caller?.reason);
    const timer = setTimeout(expire, timeoutMs);
    caller?.addEventListener("abort", forward, { once: true });
    let stop: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener("abort", stop, { once: true });
    });
    try {
        const result = await Promise.race([work(lifetime), cancelled]);
        lifetime.check();
        return result;
    } finally {
        clearTimeout(timer);
        caller?.removeEventListener("abort", forward);
        if (stop) signal.removeEventListener("abort", stop);
    }
}

/** End the retry delay immediately on cancellation and release the timer. */
export async function waitForRetry(ms: number, lifetime: RequestLifetime) {
    lifetime.check();
    const { signal } = lifetime;
    await new Promise<void>((resolve, reject) => {
        const cancel = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", cancel);
            resolve();
        }, ms);
        signal.addEventListener("abort", cancel, { once: true });
    });
    lifetime.check();
}

/** Parse HTTP delay seconds or an HTTP date for JSON and backup retries. */
export function parseRetryAfterMs(
    value: string | null,
    now: number = Date.now(),
): number | null {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
        const ms = Number(trimmed) * 1000;
        return Number.isSafeInteger(ms) ? ms : null;
    }
    // Date.parse also accepts malformed numeric delays as dates.
    if (!/^[A-Za-z]{3,9}[, ]/.test(trimmed) || !trimmed.includes(":")) {
        return null;
    }
    const date = Date.parse(trimmed);
    return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function stopStream(body: ReadableStream | ReadableStreamDefaultReader): void {
    void body.cancel().catch(() => {
        frontendLogger
            .child("API")
            .debug("Response stream cancellation failed");
    });
}

/** Dispose of an unused response without blocking on transport teardown. */
export function discardResponse(response: Response): void {
    if (response.body) stopStream(response.body);
}

async function readText(response: Response, lifetime: RequestLifetime) {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const cancel = () => stopStream(reader);
    lifetime.signal.addEventListener("abort", cancel, { once: true });
    try {
        // A pull stream keeps one read in flight and gives us the reader to cancel
        // while Response.text handles UTF-8 sequences split between chunks.
        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                const { done, value } = await reader.read();
                lifetime.check();
                if (done) controller.close();
                else controller.enqueue(value);
            },
        });
        return await new Response(stream).text();
    } catch (error) {
        if (!lifetime.signal.aborted) cancel();
        throw error;
    } finally {
        lifetime.signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}

/** Consume success and error responses under the same deadline. Keep parser diagnostics private. */
export async function readApiJson(
    response: Response,
    lifetime: RequestLifetime,
): Promise<unknown> {
    try {
        lifetime.check();
    } catch (error) {
        discardResponse(response);
        throw error;
    }
    let raw: string;
    try {
        raw = await readText(response, lifetime);
    } catch (error) {
        lifetime.check();
        if (response.ok) throw error;
        // Retain the HTTP failure and Retry-After even if the error body disconnected.
        return undefined;
    }
    if (raw === "") return undefined;
    try {
        return JSON.parse(raw);
    } catch {
        if (response.ok) throw new SyntaxError("Invalid JSON response");
        return undefined;
    }
}
