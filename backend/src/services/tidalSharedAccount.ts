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

/** Compare the sign-in envelope, which a token renewal keeps and a new sign-in replaces. */
async function isCurrentAccount(account: SharedAccount): Promise<boolean> {
    const saved = await prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: {
            ...tidalSharingSelect,
            tidalUserId: true,
            tidalRefreshToken: true,
        },
    });
    return (
        sharesTidalAccount(saved) &&
        saved?.tidalUserId === account.userId &&
        saved.tidalRefreshToken === account.source.tidalRefreshToken
    );
}

/**
 * Every API process shares this session. Another process can change the
 * sign-in while a restore runs, so check the saved account after the session
 * opens. A change saved after this check clears the session itself.
 */
async function keepCurrentSession(account: SharedAccount): Promise<boolean> {
    if (await isCurrentAccount(account).catch(() => false)) return true;
    await tidalStreamingService.clearAuth(SHARED_TIDAL_LISTENER);
    return false;
}

/**
 * Open the shared sidecar session with the admin account. The credentials go
 * only to the sidecar. Callers learn whether the session can serve listeners.
 */
export async function restoreSharedTidalAccount(
    current: () => boolean,
): Promise<boolean> {
    const account = await tidalService.getSharedAccount();
    if (!account || !current()) return false;
    const active = await tidalStreamingService
        .servesAccount(SHARED_TIDAL_LISTENER, account.userId)
        .catch(() => false);
    if (active || !current()) return active && current();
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
    return keepCurrentSession(account);
}
