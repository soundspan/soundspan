import { randomUUID } from "crypto";
import type Redis from "ioredis";
import { config } from "../config";
import { createIORedisClient } from "./ioredis";
import { logger } from "./logger";
import { withTimeout } from "./withTimeout";
import { REDIS_COMMAND_OPTIONS, redisCommandFailure } from "./ioredisCommand";
import { discardIORedis, quitIORedis } from "./ioredisShutdown";

const claimLog = logger.child("WorkerScheduler").child("SchedulerClaim");
const claimObservabilityLog = claimLog.child("Observability");
const SCHEDULER_CLAIM_RETRY_ATTEMPTS = 3;
const OBSERVABILITY_LOG_EVERY = 25;
const RELEASE_OWNED_CLAIM_SCRIPT =
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
// Optional access keeps partial config mocks in tests from failing at import.
const SCHEDULER_SKIP_WARN_THRESHOLD =
    config.workers?.schedulerClaimSkipWarnThreshold ?? 3;
// Partial test configs can omit underJest. Only a full runtime config should
// open a socket when an unrelated module imports scheduler helpers.
const connectionOptions = {
    ...REDIS_COMMAND_OPTIONS,
    lazyConnect: config.underJest !== false,
};

/** Shared scheduler-claim key for full and incremental audiobook syncs. */
export const AUDIOBOOK_SYNC_CLAIM_KEY = "scheduler-claim:audiobook-auto-sync";
/** Existing two-hour lease duration for an audiobook sync. */
export const AUDIOBOOK_SYNC_CLAIM_TTL_MS = 2 * 60 * 60 * 1000;
const AUDIOBOOK_SYNC_LEASE_SAFETY_MARGIN_MS = 10 * 60_000;
/** Sync work must finish before its serialization lease can expire. */
export const AUDIOBOOK_SYNC_WORK_TIMEOUT_MS =
    AUDIOBOOK_SYNC_CLAIM_TTL_MS - AUDIOBOOK_SYNC_LEASE_SAFETY_MARGIN_MS;
const SCHEDULER_CLAIM_PROCESS_ID = randomUUID();
/** Process-scoped owner identifier used in scheduler claim diagnostics. */
export const SCHEDULER_CLAIM_OWNER_ID = `${SCHEDULER_CLAIM_PROCESS_ID}:scheduler-claims`;

/** Outcome from a non-blocking scheduler claim attempt. */
export type SchedulerClaimResult<T> =
    Readonly<{ acquired: false }> | Readonly<{ acquired: true; value: T }>;

type RedisOperation<T> = (client: Redis, attempt: number) => Promise<T>;

const schedulerClaimSkipCounts = new Map<string, number>();
const schedulerClaimCounters = {
    acquired: 0,
    skipped: 0,
    failedAcquire: 0,
    failedRelease: 0,
    extended: 0,
    failedExtend: 0,
    retryRecoveries: 0,
};
let schedulerLockRedis: Redis = createIORedisClient(
    "worker-scheduler-locks",
    connectionOptions,
);
let closing: Promise<void> | undefined;
let quitting = false;
let pendingClaims = 0;
let resolveDrain: (() => void) | undefined;
type CommandPolicy = "once" | "retry-safe" | "release";

function finishClaim(): void {
    pendingClaims--;
    if (pendingClaims === 0) resolveDrain?.();
}

function logSchedulerClaimObservability(context: string): void {
    const counters = schedulerClaimCounters;
    claimObservabilityLog.info(
        `context=${context} workerId=${SCHEDULER_CLAIM_PROCESS_ID} owner=${SCHEDULER_CLAIM_OWNER_ID} acquired=${counters.acquired} skipped=${counters.skipped} failedAcquire=${counters.failedAcquire} failedRelease=${counters.failedRelease} extended=${counters.extended} failedExtend=${counters.failedExtend} retryRecoveries=${counters.retryRecoveries}`,
    );
}

function maybeLogSchedulerClaimObservability(context: string): void {
    const counters = schedulerClaimCounters;
    const totalEvents =
        counters.acquired +
        counters.skipped +
        counters.failedAcquire +
        counters.failedRelease +
        counters.extended +
        counters.failedExtend;
    if (totalEvents > 0 && totalEvents % OBSERVABILITY_LOG_EVERY === 0) {
        logSchedulerClaimObservability(context);
    }
}

function replaceFailedClient(failed: Redis): void {
    if (closing || failed !== schedulerLockRedis) return;
    discardIORedis(failed, claimLog);
    schedulerLockRedis = createIORedisClient(
        "worker-scheduler-locks",
        connectionOptions,
    );
}

function requireSchedulerRedis(policy: CommandPolicy): Redis {
    if (quitting || (closing && policy !== "release"))
        throw new Error("Scheduler Redis is closing");
    return schedulerLockRedis;
}

function retryError(error: unknown) {
    const reason = redisCommandFailure(error);
    // Redis error objects may carry command arguments, keys and claim tokens.
    const safe = new Error(
        `Scheduler Redis command failed (${reason ?? "unknown"})`,
    );
    return { reason, safe };
}

/** Run one command. Only reads and commands guarded by their owner may retry. */
export async function runSchedulerRedisCommand<T>(
    operationName: string,
    policy: CommandPolicy,
    operation: RedisOperation<T>,
): Promise<T> {
    for (
        let attempt = 1;
        attempt <= SCHEDULER_CLAIM_RETRY_ATTEMPTS;
        attempt++
    ) {
        const client = requireSchedulerRedis(policy);
        try {
            const result = await operation(client, attempt);
            if (closing && policy !== "release")
                throw new Error("Scheduler Redis is closing");
            return result;
        } catch (error) {
            const { reason, safe } = retryError(error);
            if (!reason || closing) throw safe;
            replaceFailedClient(client);
            if (policy === "once" || attempt === SCHEDULER_CLAIM_RETRY_ATTEMPTS)
                throw safe;
            claimLog.warn(
                `${operationName} failed due to Redis connection closure (attempt ${attempt}/${SCHEDULER_CLAIM_RETRY_ATTEMPTS})`,
                safe,
            );
            schedulerClaimCounters.retryRecoveries++;
            await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        }
    }
    throw new Error("Scheduler Redis retry limit exceeded");
}

function recordSkippedClaim(claimKey: string, operationName: string): void {
    const skippedCount = (schedulerClaimSkipCounts.get(claimKey) ?? 0) + 1;
    schedulerClaimSkipCounts.set(claimKey, skippedCount);
    schedulerClaimCounters.skipped += 1;
    const periodicWarnInterval = SCHEDULER_SKIP_WARN_THRESHOLD * 10;
    const shouldWarn =
        skippedCount === SCHEDULER_SKIP_WARN_THRESHOLD ||
        skippedCount % periodicWarnInterval === 0;
    const message = shouldWarn
        ? `${operationName} skipped ${skippedCount} consecutive time(s); claim held by another worker (owner=${SCHEDULER_CLAIM_OWNER_ID})`
        : `Skipping ${operationName}; claim is held by another worker (owner=${SCHEDULER_CLAIM_OWNER_ID})`;
    if (shouldWarn) {
        claimLog.warn(message);
    } else {
        claimLog.debug(message);
    }
    maybeLogSchedulerClaimObservability("skip");
}

function requireClaimPart(value: string): void {
    if (typeof value !== "string" || !value.trim())
        throw new Error("Invalid scheduler claim");
}

function validateLease(ttlMs: number): void {
    if (
        !Number.isSafeInteger(ttlMs) ||
        ttlMs < 1 ||
        !Number.isSafeInteger(Math.ceil(ttlMs / 1000) * 1000)
    )
        throw new RangeError("Invalid scheduler claim lifetime");
}

function renewOwnedLease(
    client: Redis,
    key: string,
    owner: string,
    ttlMs: number,
) {
    return client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
        1,
        key,
        owner,
        ttlMs,
    );
}

async function tryAcquire(
    client: Redis,
    attempt: number,
    key: string,
    token: string,
    seconds: number,
) {
    const reply = await client.set(key, token, "EX", seconds, "NX");
    if (reply === "OK") return true;
    if (reply !== null || attempt === 1 || closing) return false;
    // An earlier SET may own the key. Only restore a full lease when
    // Redis still holds this invocation's unique token.
    return (await renewOwnedLease(client, key, token, seconds * 1000)) === 1;
}

/** Attempt to acquire a shared Redis claim without waiting. */
export async function acquireSchedulerClaim(
    claimKey: string,
    ttlMs: number,
    operationName: string,
): Promise<string | null> {
    requireClaimPart(claimKey);
    validateLease(ttlMs);
    const claimToken = `${SCHEDULER_CLAIM_OWNER_ID}:${randomUUID()}`;
    const ttlSeconds = Math.ceil(ttlMs / 1000);
    if (closing) throw new Error("Scheduler Redis is closing");
    pendingClaims++;
    try {
        const acquired = await runSchedulerRedisCommand(
            `claim acquire for ${operationName}`,
            "retry-safe",
            (client, attempt) =>
                tryAcquire(client, attempt, claimKey, claimToken, ttlSeconds),
        );
        if (closing) throw new Error("Scheduler Redis is closing");
        if (!acquired) {
            recordSkippedClaim(claimKey, operationName);
            return null;
        }
        schedulerClaimSkipCounts.delete(claimKey);
        schedulerClaimCounters.acquired++;
        claimLog.debug(
            `Acquired claim for ${operationName} (owner=${SCHEDULER_CLAIM_OWNER_ID})`,
        );
        maybeLogSchedulerClaimObservability("acquire");
        return claimToken;
    } catch (error) {
        if (closing)
            await releaseSchedulerClaim(claimKey, claimToken, operationName);
        throw error;
    } finally {
        finishClaim();
    }
}

function recordClaimFailure(operationName: string, error: unknown): void {
    schedulerClaimCounters.failedAcquire += 1;
    claimLog.error(
        `Failed to claim ${operationName}; skipping cycle (owner=${SCHEDULER_CLAIM_OWNER_ID})`,
        error,
    );
    maybeLogSchedulerClaimObservability("failed-acquire");
}

/** Compare and delete a claim token through the shared Redis client. */
export async function compareAndDeleteSchedulerClaim(
    claimKey: string,
    claimToken: string,
    operationName: string,
): Promise<boolean> {
    requireClaimPart(claimKey);
    requireClaimPart(claimToken);
    const deleted = await runSchedulerRedisCommand(
        `claim release for ${operationName}`,
        "release",
        (client) =>
            client.eval(RELEASE_OWNED_CLAIM_SCRIPT, 1, claimKey, claimToken),
    );
    return deleted === 1;
}

/** Release a shared claim when the supplied token still owns it. */
export async function releaseSchedulerClaim(
    claimKey: string,
    claimToken: string,
    operationName: string,
): Promise<void> {
    try {
        await compareAndDeleteSchedulerClaim(
            claimKey,
            claimToken,
            operationName,
        );
    } catch (error) {
        schedulerClaimCounters.failedRelease += 1;
        claimLog.warn(
            `Failed to release claim for ${operationName} (owner=${SCHEDULER_CLAIM_OWNER_ID})`,
            error,
        );
        maybeLogSchedulerClaimObservability("failed-release");
    }
}

function recordClaimExtension(extended: boolean): void {
    schedulerClaimCounters[extended ? "extended" : "failedExtend"] += 1;
    maybeLogSchedulerClaimObservability(extended ? "extend" : "failed-extend");
}

/** Extend a scheduler claim when the caller still owns its token. */
export async function extendSchedulerClaim(
    claimKey: string,
    claimToken: string,
    ttlMs: number,
): Promise<boolean> {
    try {
        requireClaimPart(claimKey);
        requireClaimPart(claimToken);
        validateLease(ttlMs);
        const extended = await runSchedulerRedisCommand(
            "claim extension",
            "retry-safe",
            (client) => renewOwnedLease(client, claimKey, claimToken, ttlMs),
        );
        recordClaimExtension(extended === 1);
        return extended === 1;
    } catch (error) {
        recordClaimExtension(false);
        throw error;
    }
}

/** Runs an operation under the Redis lease used by scheduled worker claims. */
export async function runWithSchedulerClaim<T>(
    claimKey: string,
    ttlMs: number,
    operationName: string,
    operation: (claimToken: string) => Promise<T>,
): Promise<SchedulerClaimResult<T>> {
    if (closing) return { acquired: false };
    // Keep the handoff covered after the acquisition promise has resolved.
    pendingClaims++;
    let claimToken: string | null = null;
    try {
        try {
            claimToken = await acquireSchedulerClaim(
                claimKey,
                ttlMs,
                operationName,
            );
        } catch (error) {
            recordClaimFailure(operationName, error);
            return { acquired: false };
        }
        if (!claimToken || closing) return { acquired: false };
        return { acquired: true, value: await operation(claimToken) };
    } finally {
        if (claimToken)
            await releaseSchedulerClaim(claimKey, claimToken, operationName);
        finishClaim();
    }
}

async function drainSchedulerClaims(): Promise<void> {
    if (pendingClaims > 0) {
        const idle = new Promise<void>((resolve) => {
            resolveDrain = resolve;
        });
        await withTimeout(
            () => idle,
            REDIS_COMMAND_OPTIONS.commandTimeout,
            "Scheduler claim drain",
            claimLog,
        );
        resolveDrain = undefined;
    }
    quitting = true;
    await quitIORedis(schedulerLockRedis, claimLog);
}

/** Stop new claims and allow pending owners a bounded release window before QUIT. */
export function shutdownSchedulerClaimRedis(): Promise<void> {
    closing ??= Promise.resolve().then(drainSchedulerClaims);
    return closing;
}
