import { prisma } from "../utils/db";
import { tidalService } from "./tidal";
import {
    SHARED_TIDAL_LISTENER,
    sharesTidalAccount,
    tidalSharingSelect,
} from "./tidalSharing";
import { tidalStreamingService } from "./tidalStreaming";

type SharedAccount = NonNullable<
    Awaited<ReturnType<typeof tidalService.getSharedAccount>>
>;

/** The saved sign-in matches the one this restore used, was replaced, or is not shared. */
type AccountState = "current" | "replaced" | "ended";

/** A token renewal keeps the sign-in envelope and a new sign-in replaces it. */
async function checkSavedAccount(
    account: SharedAccount,
    country: string,
): Promise<AccountState> {
    const saved = await prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: {
            ...tidalSharingSelect,
            tidalUserId: true,
            tidalRefreshToken: true,
            tidalCountryCode: true,
        },
    });
    if (!sharesTidalAccount(saved)) return "ended";
    return saved?.tidalUserId === account.userId &&
        saved.tidalRefreshToken === account.source.tidalRefreshToken &&
        (saved.tidalCountryCode || "US") === country
        ? "current"
        : "replaced";
}

function servesAccount(account: SharedAccount): Promise<boolean> {
    return tidalStreamingService
        .servesAccount(SHARED_TIDAL_LISTENER, account.userId)
        .catch(() => false);
}

/** Send the credentials only to the sidecar. Return the country of the opened session. */
async function openSession(account: SharedAccount) {
    const reply = await tidalStreamingService.restoreSession(
        SHARED_TIDAL_LISTENER,
        {
            access_token: account.accessToken,
            refresh_token: account.refreshToken,
            user_id: account.userId,
            expected_user_id: account.userId,
            country_code: account.countryCode,
        },
    );
    if (reply === "superseded") return reply;
    if (!reply || reply.user_id !== account.userId) return null;
    if (!reply.refreshed) return { country: account.countryCode };
    await tidalService.saveSharedRefresh(account, reply);
    return { country: reply.country_code };
}

const OTHER_RESTORE_CHECKS = 10;
const OTHER_RESTORE_WAIT_MS = 500;

/** Another process opens the same session. Wait for it for at most five seconds. */
async function waitForOtherRestore(
    account: SharedAccount,
    current: () => boolean,
): Promise<boolean> {
    for (let check = 0; check < OTHER_RESTORE_CHECKS && current(); check++) {
        if (await servesAccount(account)) return current();
        await new Promise((resolve) =>
            setTimeout(resolve, OTHER_RESTORE_WAIT_MS),
        );
    }
    return false;
}

// One retry covers a sign-in that lands during the first restore.
const MAX_RESTORES = 2;

/**
 * Open the shared sidecar session with the admin account.
 *
 * Every API process and worker shares this session, and another one can change
 * the sign-in while a restore runs. Check the saved account after the session
 * opens. If it was replaced, open the new account instead of closing a session
 * that the other process may have opened already. A change saved after the
 * check clears the session itself.
 */
export async function restoreSharedTidalAccount(
    current: () => boolean,
): Promise<boolean> {
    let outdated: string | null = null;
    for (let restore = 0; restore < MAX_RESTORES; restore++) {
        const account = await tidalService.getSharedAccount();
        if (!account || !current()) return false;
        // The first restore can leave this account open with older details.
        const reusable = account.userId !== outdated;
        const active = reusable && (await servesAccount(account));
        if (active || !current()) return active && current();
        const session = await openSession(account);
        if (!session) return false;
        if (session === "superseded")
            return waitForOtherRestore(account, current);
        const state = await checkSavedAccount(account, session.country).catch(
            () => "ended",
        );
        if (state === "current") return true;
        if (state === "ended") break;
        outdated = account.userId;
    }
    await tidalStreamingService.clearAuth(SHARED_TIDAL_LISTENER);
    return false;
}
