import { api, hasApiErrorStatus } from "@/lib/api";
import type { OfflineAccount } from "@/lib/deviceLibrary/access";
import {
    closeDeviceLibrary,
    deviceAccess,
    getUnsupportedReason,
    openDeviceLibrary,
} from "@/lib/deviceLibrary/runtime";
import { frontendLogger } from "@/lib/logger";

/**
 * Connects sign-in state with saved music. A failure here never blocks a
 * normal sign-in or sign-out.
 */

export { closeDeviceLibrary };

const log = frontendLogger.child("OfflineAuth");

/**
 * True when no server answered. A gateway error counts, because the web app
 * can be up while its backend is down. A rejection never counts.
 */
export function isServerFailure(error: unknown): boolean {
    if (!(error instanceof Error)) return true;
    if (hasApiErrorStatus(error, 401)) return !isSessionRejected(error);
    if (!("status" in error)) return error.message !== "Session changed";
    const { status } = error;
    return typeof status === "number" && (status === 408 || status >= 500);
}

/**
 * True when the server rejected the stored session. The API client removes
 * the tokens then. A 401 with a usable refresh token only means that the
 * token could not be renewed yet, or that a proxy asked for its own sign-in.
 */
export function isSessionRejected(error: unknown): boolean {
    const canRenew = Boolean(api.getToken() && api.getRefreshToken());
    return hasApiErrorStatus(error, 401) && !canRenew;
}

/** Opens saved music for the stored session when offline access allows it. */
export async function unlockOfflineAccount(): Promise<OfflineAccount | null> {
    if (getUnsupportedReason()) return null;
    try {
        const account = await deviceAccess.findOfflineAccount();
        if (account) await openDeviceLibrary(account.scope);
        return account;
    } catch {
        log.warn("Offline access could not be checked");
        return null;
    }
}

/** Locks saved music after the server rejected the session. */
export async function lockRejectedAccount(): Promise<void> {
    closeDeviceLibrary();
    try {
        await deviceAccess.reject();
    } catch {
        log.warn("The rejected account could not be recorded");
    }
}

/** Ends access to saved music and deletes it unless the listener keeps it. */
export async function endDeviceSession(keepFiles: boolean): Promise<void> {
    closeDeviceLibrary();
    try {
        await deviceAccess.signOut(keepFiles);
    } catch {
        log.error("Saved music could not be removed at sign-out");
    }
}
