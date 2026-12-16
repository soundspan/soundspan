import { logger } from "./logger";

const EXPIRED = Symbol("timed-out");
const MAX_TIMER_MS = 2_147_483_647;

/** The caller's deadline passed. A dependency failure keeps its original identity. */
export class BudgetExpiredError extends Error {}

type Expiry = "detach" | "settle" | (() => void);

// Metadata waits must not keep a process alive. Owned work keeps its timer
// referenced and can request cancellation or a bounded wait for settlement.
async function raceTimer<T>(
    start: () => Promise<T>,
    timeoutMs: number,
    expiry: Expiry,
): Promise<T | typeof EXPIRED> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<typeof EXPIRED>((resolve) => {
        timer = setTimeout(() => {
            resolve(EXPIRED);
            if (typeof expiry === "function") expiry();
        }, timeoutMs);
        if (expiry === "detach") timer.unref?.();
    });
    try {
        return await Promise.race([start(), limit]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Wait until an absolute deadline for a shared provider or Redis operation.
 * Album cover, artist image and track album lookups cannot cancel the underlying
 * adapter. Observe late settlement without extending the resolver's budget.
 */
export async function withinBudget<T>(
    operation: () => Promise<T>,
    deadlineMs: number,
    allowanceMs = MAX_TIMER_MS,
): Promise<T> {
    const startedAt = Date.now();
    const remaining = deadlineMs - startedAt;
    const waitMs = Math.min(allowanceMs, remaining);
    if (
        !Number.isSafeInteger(waitMs) ||
        waitMs <= 0 ||
        remaining > MAX_TIMER_MS
    ) {
        throw new BudgetExpiredError("Budget expired");
    }
    const expiresAt = startedAt + waitMs;
    const value = await raceTimer(operation, waitMs, "detach");
    // The event loop may resume the task before delivering an overdue timer.
    if (value === EXPIRED || Date.now() >= expiresAt) {
        throw new BudgetExpiredError("Budget expired");
    }
    return value;
}

type TimeoutLogger = Pick<typeof logger, "warn">;
const MIN_POST_ABORT_SETTLE_MS = 30_000;

/** Explicit outcome returned by cancellation-aware timeout callers. */
export type TimeoutResult<T> =
    { ok: true; value: T } | { ok: false; timedOut: true };

/** Options selecting the cancellation-aware discriminated timeout contract. */
export interface TimeoutResultOptions {
    result: true;
    logger?: TimeoutLogger;
}

async function waitForAbortedSettlement<T>(
    operationPromise: Promise<T>,
    settleTimeoutMs: number,
    operationName: string,
    timeoutLogger: TimeoutLogger,
): Promise<void> {
    const observed = operationPromise.then(
        () => undefined,
        () => undefined,
    );
    if (
        (await raceTimer(() => observed, settleTimeoutMs, "settle")) === EXPIRED
    ) {
        timeoutLogger.warn(
            `Aborted operation did not settle within ${settleTimeoutMs}ms: ${operationName}`,
        );
    }
}

export function withTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    operationName: string,
    options: TimeoutResultOptions,
): Promise<TimeoutResult<T>>;

export function withTimeout<T>(
    operation: () => Promise<T>,
    timeoutMs: number,
    operationName: string,
    timeoutLogger?: TimeoutLogger,
): Promise<T | undefined>;

/** Runs an operation until its deadline and aborts timed-out owned work. */
export async function withTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    operationName: string,
    loggerOrOptions: TimeoutLogger | TimeoutResultOptions = logger,
): Promise<T | undefined | TimeoutResult<T>> {
    const options = "result" in loggerOrOptions ? loggerOrOptions : undefined;
    const timeoutLogger: TimeoutLogger =
        options?.logger ??
        ("warn" in loggerOrOptions ? loggerOrOptions : logger);
    const controller = new AbortController();
    const pending = Promise.resolve().then(() => operation(controller.signal));
    const outcome = await raceTimer(
        () => pending,
        timeoutMs,
        () => {
            timeoutLogger.warn(
                `Operation timed out after ${timeoutMs}ms: ${operationName}`,
            );
            controller.abort(new Error(`${operationName} timed out`));
        },
    );
    if (outcome !== EXPIRED) {
        return options ? { ok: true, value: outcome } : outcome;
    }
    if (!options) return undefined;
    await waitForAbortedSettlement(
        pending,
        Math.max(timeoutMs, MIN_POST_ABORT_SETTLE_MS),
        operationName,
        timeoutLogger,
    );
    return { ok: false, timedOut: true };
}
