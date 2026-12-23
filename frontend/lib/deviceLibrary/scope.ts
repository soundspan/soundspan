import type { DeviceProfile } from "./types";

/** The server that a page talks to. */
export interface DeviceServerIdentity {
    origin: string;
    apiBase: string;
}

/** Where saved music belongs. Nothing reads across scopes. */
export interface DeviceScope extends DeviceServerIdentity {
    userId: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Lifetime of a refresh token, and of offline access without the server. */
export const OFFLINE_ACCESS_MS = 30 * DAY_MS;
/** Clock drift that does not count as a clock set back on purpose. */
const CLOCK_TOLERANCE_MS = 10 * 60 * 1000;

/** Builds the key that every stored record of one account carries. */
export function toScopeKey({ origin, apiBase, userId }: DeviceScope): string {
    return JSON.stringify([origin, apiBase, userId]);
}

/** True when a stored key belongs to this server, and to the given user. */
export function isScopeOf(
    key: string,
    server: DeviceServerIdentity & { userId?: string },
): boolean {
    try {
        const parts: unknown = JSON.parse(key);
        if (!Array.isArray(parts) || parts.length !== 3) return false;
        const [origin, apiBase, userId] = parts;
        return (
            origin === server.origin &&
            apiBase === server.apiBase &&
            typeof userId === "string" &&
            userId !== "" &&
            (server.userId === undefined || server.userId === userId)
        );
    } catch {
        return false;
    }
}

/** Milliseconds of offline access that remain. Zero means locked. */
export function remainingOfflineAccess(
    profile: Pick<DeviceProfile, "checkedAt" | "rejectedAt">,
    now: number,
): number {
    if (profile.rejectedAt !== null) return 0;
    const age = now - profile.checkedAt;
    if (age < -CLOCK_TOLERANCE_MS) return 0;
    return Math.max(0, OFFLINE_ACCESS_MS - Math.max(0, age));
}

/**
 * True when the files of a rejected account may be deleted. The period starts
 * at the rejection, so an expired session leaves 30 days to sign in again.
 */
export function isAbandoned(
    profile: Pick<DeviceProfile, "rejectedAt">,
    now: number,
): boolean {
    return (
        profile.rejectedAt !== null &&
        now - profile.rejectedAt > OFFLINE_ACCESS_MS
    );
}
