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
): Promise<AccountState> {
    const saved = await prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: {
            ...tidalSharingSelect,
            tidalUserId: true,
            tidalRefreshToken: true,
        },
    });
    if (!sharesTidalAccount(saved)) return "ended";
    return saved?.tidalUserId === account.userId &&
        saved.tidalRefreshToken === account.source.tidalRefreshToken
        ? "current"
        : "replaced";
}

/** Send the credentials only to the sidecar. Report whether it opened this account. */
async function openSession(account: SharedAccount): Promise<boolean> {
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
    if (!reply || reply.user_id !== account.userId) return false;
    if (reply.refreshed) await tidalService.saveSharedRefresh(account, reply);
    return true;
}

// One retry covers a sign-in that lands during the first restore.
const MAX_RESTORES = 2;

/**
 * Open the shared sidecar session with the admin account.
 *
 * Every API process shares this session, and another one can change the
 * sign-in while a restore runs. Check the saved account after the session
 * opens. If it was replaced, open the new account instead of closing a session
 * that the other process may have opened already. A change saved after the
 * check clears the session itself.
 */
export async function restoreSharedTidalAccount(
    current: () => boolean,
): Promise<boolean> {
    for (let restore = 0; restore < MAX_RESTORES; restore++) {
        const account = await tidalService.getSharedAccount();
        if (!account || !current()) return false;
        const active = await tidalStreamingService
            .servesAccount(SHARED_TIDAL_LISTENER, account.userId)
            .catch(() => false);
        if (active || !current()) return active && current();
        if (!(await openSession(account))) return false;
        const state = await checkSavedAccount(account).catch(() => "ended");
        if (state === "current") return true;
        if (state === "ended") break;
    }
    await tidalStreamingService.clearAuth(SHARED_TIDAL_LISTENER);
    return false;
}
