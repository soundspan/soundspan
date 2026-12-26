/** Per-user limits for album requests that people make themselves. */
import type { Prisma } from "@prisma/client";
import { config } from "../config";

/** Milliseconds in one 24-hour request policy window. */
export const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** Statuses of a request that still waits for its album. */
export const OPEN_REQUEST_STATUSES = ["pending", "approved"] as const;
const DAYS_PER_WEEK = 7;

type LimitDatabase = Pick<Prisma.TransactionClient, "musicRequest" | "user">;

/** One limit with the caller's current use of it. */
interface RequestAllowance {
    limit: number;
    used: number;
}

/** The limits that apply to one user. Null means that a limit does not apply. */
export interface RequestAllowances {
    daily: RequestAllowance | null;
    weekly: RequestAllowance | null;
    open: RequestAllowance | null;
}

/** Stable reason why a user cannot submit another request now. */
export type RequestLimitCode = "daily_cap" | "weekly_cap" | "open_cap";

function countRecent(
    database: LimitDatabase,
    userId: string,
    days: number,
    now: Date,
): Promise<number> {
    const cutoff = new Date(now.getTime() - days * ONE_DAY_MS);
    return database.musicRequest.count({
        where: { userId, origin: "user", createdAt: { gt: cutoff } },
    });
}

function countOpen(database: LimitDatabase, userId: string): Promise<number> {
    return database.musicRequest.count({
        where: {
            userId,
            origin: "user",
            status: { in: [...OPEN_REQUEST_STATUSES] },
        },
    });
}

async function allowance(
    limit: number | null,
    count: () => Promise<number>,
): Promise<RequestAllowance | null> {
    return limit === null ? null : { limit, used: await count() };
}

/**
 * Load the limits of one user and what the user has used of them. A personal
 * weekly limit replaces the server-wide daily cap.
 */
export async function loadRequestAllowances(
    database: LimitDatabase,
    userId: string,
    now = new Date(),
): Promise<RequestAllowances> {
    const user = await database.user.findUnique({
        where: { id: userId },
        select: { requestOpenLimit: true, requestWeeklyLimit: true },
    });
    const weeklyLimit = user?.requestWeeklyLimit ?? null;
    const openLimit = user?.requestOpenLimit ?? null;
    const dailyLimit =
        weeklyLimit === null ? config.requests.dailyCapPerUser : null;
    return {
        daily: await allowance(dailyLimit, () =>
            countRecent(database, userId, 1, now),
        ),
        weekly: await allowance(weeklyLimit, () =>
            countRecent(database, userId, DAYS_PER_WEEK, now),
        ),
        open: await allowance(openLimit, () => countOpen(database, userId)),
    };
}

/** Requests left in one allowance, or null when its limit does not apply. */
export function remainingRequests(
    allowed: RequestAllowance | null,
): number | null {
    return allowed && Math.max(0, allowed.limit - allowed.used);
}

const isReached = (allowed: RequestAllowance | null) =>
    remainingRequests(allowed) === 0;

/** The first limit that blocks another request, with a message for the user. */
export function findReachedLimit({
    daily,
    weekly,
    open,
}: RequestAllowances): { code: RequestLimitCode; message: string } | null {
    if (isReached(open)) {
        return {
            code: "open_cap",
            message: `Open request limit reached (${open?.limit}). Wait for an album to arrive or cancel a pending request`,
        };
    }
    if (isReached(weekly)) {
        return {
            code: "weekly_cap",
            message: `Weekly request limit reached (${weekly?.limit} in 7 days)`,
        };
    }
    return isReached(daily)
        ? { code: "daily_cap", message: "Daily request limit reached" }
        : null;
}
