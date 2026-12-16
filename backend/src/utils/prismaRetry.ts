import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { logger } from "./logger";

const log =
    typeof logger.child === "function" ? logger.child("PrismaRetry") : logger;
const MAX_ATTEMPTS = 3;
// Node resets an overflowed timeout to 1 ms. Check the last delay too.
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_DELAY_MS = 250;
const RETRYABLE_CODES = new Set(["P1001", "P1002", "P1017", "P2024", "P2037"]);

/** Per-call adjustments for the shared bounded Prisma retry policy. */
export interface PrismaRetryOptions {
    attempts?: number;
    signal?: AbortSignal;
    unknownRequest?: "engine-only";
    baseDelayMs?: number;
    labelPrefix?: string;
    disconnectOnP2037?: boolean;
    p2037DelayMs?: number;
}

function checkedAttempts(options: PrismaRetryOptions): number {
    const attempts = options.attempts ?? MAX_ATTEMPTS;
    if (
        !Number.isInteger(attempts) ||
        attempts < 1 ||
        attempts > MAX_ATTEMPTS
    ) {
        throw new RangeError("Invalid Prisma retry count");
    }
    const multiplier = Math.max(1, attempts - 1);
    for (const delay of [options.baseDelayMs, options.p2037DelayMs]) {
        if (
            delay !== undefined &&
            (!Number.isInteger(delay) ||
                delay < 1 ||
                delay * multiplier > MAX_TIMER_MS)
        ) {
            throw new RangeError("Invalid Prisma retry delay");
        }
    }
    return attempts;
}

/**
 * Classify transient failures. The caller still owns the decision that
 * repeating the specific operation is safe.
 */
export function isRetryablePrismaError(
    error: unknown,
    unknownRequest?: PrismaRetryOptions["unknownRequest"],
): boolean {
    if (typeof error !== "string" && !(error instanceof Error)) return false;
    if (
        error instanceof Error &&
        (error.name === "AbortError" ||
            ("code" in error && error.code === "ABORT_ERR") ||
            error.name === "PrismaClientValidationError")
    )
        return false;
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
        return RETRYABLE_CODES.has(error.code);
    }
    if (error instanceof Prisma.PrismaClientRustPanicError) return true;
    const message = typeof error === "string" ? error : error.message;
    if (typeof message !== "string") return false;
    if (
        message.includes("Response from the Engine was empty") ||
        message.includes("Engine has already exited")
    )
        return true;
    if (
        unknownRequest === "engine-only" &&
        error instanceof Prisma.PrismaClientUnknownRequestError
    )
        return false;
    return (
        message.includes("Can't reach database server") ||
        message.includes("Connection reset")
    );
}

function isP2037(error: unknown): boolean {
    return (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2037"
    );
}

function retryDelayMs(
    error: unknown,
    attempt: number,
    options: PrismaRetryOptions,
): number {
    const baseDelayMs = options.baseDelayMs ?? DEFAULT_DELAY_MS;
    const selectedDelay =
        isP2037(error) && options.p2037DelayMs !== undefined
            ? options.p2037DelayMs
            : baseDelayMs;
    return selectedDelay * attempt;
}

async function connectionStep(step: "disconnect" | "connect"): Promise<void> {
    try {
        if (step === "disconnect") await prisma.$disconnect();
        else await prisma.$connect();
    } catch {
        // Prisma can reopen the pool lazily on the next permitted operation.
        log.warn("Prisma reconnect step failed", { step });
    }
}

/** Reopen Prisma for a retry the caller has already established is safe. */
export async function reconnectForRetry(
    error: unknown,
    options: PrismaRetryOptions = {},
): Promise<void> {
    options.signal?.throwIfAborted();
    if (isP2037(error) && options.disconnectOnP2037) {
        await connectionStep("disconnect");
        options.signal?.throwIfAborted();
    }
    await connectionStep("connect");
}

function retryDelay(delay: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, delay);
    });
}

function logRetry(
    label: string,
    attempt: number,
    attempts: number,
    error: unknown,
): void {
    // Known errors passed the allowlist. Messages and stacks may contain private data.
    const code =
        error instanceof Prisma.PrismaClientKnownRequestError
            ? error.code
            : "transient";
    log.warn(`${label} failed (attempt ${attempt}/${attempts}), retrying`, {
        code,
    });
}

/** Retry an idempotent operation. Abort stops future work and leaves in-flight Prisma calls to settle. */
export async function withPrismaRetry<T>(
    label: string,
    operation: () => Promise<T>,
    options: PrismaRetryOptions = {},
): Promise<T> {
    const policy = { ...options };
    const attempts = checkedAttempts(policy);
    const description = policy.labelPrefix
        ? `${policy.labelPrefix} ${label}`
        : label;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        policy.signal?.throwIfAborted();
        try {
            return await operation();
        } catch (error) {
            if (
                attempt >= attempts ||
                !isRetryablePrismaError(error, policy.unknownRequest)
            )
                throw error;
            policy.signal?.throwIfAborted();
            logRetry(description, attempt, attempts, error);
            await reconnectForRetry(error, policy);
            await retryDelay(
                retryDelayMs(error, attempt, policy),
                policy.signal,
            );
        }
    }
    throw new Error(`${label} retry attempts exhausted`);
}
