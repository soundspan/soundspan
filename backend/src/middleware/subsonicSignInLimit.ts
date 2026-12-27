import { createHash } from "node:crypto";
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
// A stalled check must not hold up the other clients behind one address.
const MAX_WAIT_FOR_EARLIER_MS = 5_000;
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

/**
 * An API key names its own account, so a username next to it is ignored. The
 * username is hashed because a form POST can carry one of up to 1 MB.
 */
function accountKey(req: Request): string {
    const apiKey = readQueryString(req, "apiKey");
    const username = readQueryString(req, "u");
    const account = apiKey
        ? `key:${hashApiKey(apiKey)}`
        : `user:${createHash("sha256").update(username).digest("hex")}`;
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

async function isSignInBlocked(req: Request): Promise<boolean> {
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
async function recordSignInFailure(req: Request): Promise<boolean> {
    if (await accountLimit.recordFailure(req)) return true;
    return addressLimit.recordFailure(req);
}

/** The latest sign-in of each address that is not counted yet. */
const latestSignIns = new Map<string, Promise<unknown>>();

/** Waits until an earlier sign-in is counted, for a limited time. */
async function waitForEarlier(earlier: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, MAX_WAIT_FOR_EARLIER_MS);
    });
    await Promise.race([Promise.allSettled([earlier]), deadline]);
    clearTimeout(timer);
}

/** Resolves to null for a right credential, else as recordSignInFailure. */
async function countSignIn(
    req: Request,
    failed: Promise<boolean>,
    earlier: Promise<unknown> | undefined,
): Promise<boolean | null> {
    // A check that throws keeps its place, so later sign-ins still wait.
    await Promise.allSettled([failed]);
    if (earlier) await waitForEarlier(earlier);
    return (await failed) ? recordSignInFailure(req) : null;
}

/**
 * Counts a sign-in if it failed, and resolves to true when the client must be
 * told that it is blocked instead of the result.
 *
 * Many guesses can pass the mounted limiter together, before any of them has
 * failed. Checks run at the same time, but each one is settled only after the
 * earlier ones from its address. A right guess, which can take less time than
 * a wrong one, therefore does not get its answer before their failures count.
 */
export async function settleSignIn(
    req: Request,
    failed: Promise<boolean>,
): Promise<boolean> {
    const address = addressKey(req);
    const counted = countSignIn(req, failed, latestSignIns.get(address));
    latestSignIns.set(address, counted);
    try {
        return (await counted) ?? (await isSignInBlocked(req));
    } finally {
        if (latestSignIns.get(address) === counted) {
            latestSignIns.delete(address);
        }
    }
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
