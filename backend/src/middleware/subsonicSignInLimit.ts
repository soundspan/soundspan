import type { Request, RequestHandler, Response } from "express";
import {
    ipKeyGenerator,
    rateLimit,
    type IncrementResponse,
    type Options,
    type Store,
} from "express-rate-limit";
import { hashApiKey } from "../utils/apiKeyHash";
import { logger } from "../utils/logger";
import {
    getResponseFormat,
    sendSubsonicError,
    SubsonicErrorCode,
} from "../utils/subsonicResponse";
import {
    createRedisRateLimitOptions,
    type ReadableRateLimitStore,
} from "./rateLimitStore";

// Subsonic reports a failed sign-in with HTTP 200, and playback that the
// listener stops never finishes its response. Neither the status code nor the
// end of the response shows whether a sign-in failed. The auth middleware
// therefore records each failure here, and nothing else counts.

const WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_FAILURE_LIMIT = 30;
// Bounds one address that tries many accounts. Four accounts whose apps still
// use an old password leave attempts for everyone else in the household.
const ADDRESS_FAILURE_LIMIT = 150;
// A form POST can carry a username of up to 1 MB. Do not store that in Redis.
const MAX_USERNAME_KEY_LENGTH = 128;
const BLOCKED_MESSAGE =
    "Too many failed sign-in attempts. Try again in 15 minutes.";

const signInLimitLog = logger.child("SubsonicSignInLimit");

/** Judges a request by the recorded failures and does not count the request. */
class RecordedFailuresStore implements Store {
    readonly prefix?: string;

    constructor(private readonly failures: ReadableRateLimitStore) {
        this.prefix = failures.prefix;
    }

    init(options: Options): void {
        this.failures.init?.(options);
    }

    async increment(key: string): Promise<IncrementResponse> {
        const recorded = await this.failures.get(key);
        return {
            totalHits: (recorded?.totalHits ?? 0) + 1,
            resetTime: recorded?.resetTime,
        };
    }

    decrement(): void {}

    async resetKey(key: string): Promise<void> {
        await this.failures.resetKey(key);
    }
}

interface FailureLimit {
    rejectBlocked: RequestHandler;
    isReached(req: Request): Promise<boolean>;
    /** Resolves to true when this failure is beyond the limit. */
    recordFailure(req: Request): Promise<boolean>;
}

function createFailureLimit(
    name: string,
    limit: number,
    keyGenerator: (req: Request) => string,
): FailureLimit {
    const { store: failures, ...storeOptions } = createRedisRateLimitOptions(
        name,
        { fallback: "memory" },
    );
    return {
        rejectBlocked: rateLimit({
            windowMs: WINDOW_MS,
            max: limit,
            keyGenerator,
            handler: sendSignInBlocked,
            ...storeOptions,
            store: new RecordedFailuresStore(failures),
        }),
        async isReached(req) {
            const recorded = await failures.get(keyGenerator(req));
            return (recorded?.totalHits ?? 0) >= limit;
        },
        async recordFailure(req) {
            const { totalHits } = await failures.increment(keyGenerator(req));
            if (totalHits === limit) {
                signInLimitLog.warn("Subsonic sign-in limit reached", {
                    limiter: name,
                    ip: req.ip,
                });
            }
            return totalHits > limit;
        },
    };
}

function readQueryString(req: Request, key: string): string {
    const value = req.query[key];
    return typeof value === "string" ? value : "";
}

function addressKey(req: Request): string {
    return ipKeyGenerator(req.ip || "");
}

/** An API key names its own account, so a username next to it is ignored. */
function accountKey(req: Request): string {
    const apiKey = readQueryString(req, "apiKey");
    const account = apiKey
        ? `key:${hashApiKey(apiKey)}`
        : `user:${readQueryString(req, "u").slice(0, MAX_USERNAME_KEY_LENGTH)}`;
    return `${addressKey(req)}:${account}`;
}

const accountLimit = createFailureLimit(
    "subsonic-auth",
    ACCOUNT_FAILURE_LIMIT,
    accountKey,
);
const addressLimit = createFailureLimit(
    "subsonic-auth-address",
    ADDRESS_FAILURE_LIMIT,
    addressKey,
);

/** Rejects requests from an address or account with too many failed sign-ins. */
export const subsonicRateLimiter: RequestHandler[] = [
    addressLimit.rejectBlocked,
    accountLimit.rejectBlocked,
];

/** Reports whether the address or the account of a request is blocked. */
export async function isSignInBlocked(req: Request): Promise<boolean> {
    const reached = await Promise.all([
        addressLimit.isReached(req),
        accountLimit.isReached(req),
    ]);
    return reached.includes(true);
}

/**
 * Counts one failed sign-in. Resolves to true when it is beyond a limit.
 * Failures beyond the account limit do not count against the address, so that
 * one app with an old password cannot block the other accounts there.
 */
export async function recordSignInFailure(req: Request): Promise<boolean> {
    if (await accountLimit.recordFailure(req)) return true;
    return addressLimit.recordFailure(req);
}

/**
 * Tells a blocked client to wait. Clients read the protocol body, not the HTTP
 * status. The generic code keeps them from asking for a new password.
 */
export function sendSignInBlocked(req: Request, res: Response): void {
    sendSubsonicError(
        res,
        SubsonicErrorCode.GENERIC,
        BLOCKED_MESSAGE,
        getResponseFormat(req.query),
        readQueryString(req, "callback") || undefined,
    );
}
