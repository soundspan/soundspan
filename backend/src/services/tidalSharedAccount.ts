import { tidalService } from "./tidal";
import { SHARED_TIDAL_LISTENER } from "./tidalSharing";
import { tidalStreamingService } from "./tidalStreaming";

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
    if (!reply.refreshed) return true;
    return tidalService.saveSharedRefresh(account, reply);
}
