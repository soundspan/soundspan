import { config } from "../config";
import { prisma } from "../utils/db";
import { encrypt } from "../utils/encryption";
import { asPlainObject } from "../utils/plainObject";
import { logger } from "../utils/logger";
import {
    ListenerCredentials,
    type CredentialAttempt,
} from "./listenerCredentials";
import { hasTidalStatus, tidalPollWait } from "./tidalDeviceAuth";
import {
    clearTidalSharingCache,
    isTidalShared,
    resolveTidalListener,
    SHARED_TIDAL_LISTENER,
} from "./tidalSharing";
import { tidalStreamingService } from "./tidalStreaming";

const authLog = logger.child("TidalStreaming");
const credentials = new ListenerCredentials(
    Date.now,
    config.nodeEnv === "test" ? 0 : 1000,
);
type Current = () => boolean;
type CheckAccess = () => Promise<boolean>;

/** Check the administrator switch. Only credential setup requires a health probe. */
export async function tidalAccess(closed: () => boolean, setup = false) {
    if (closed()) return "closed";
    const enabled = await tidalStreamingService.isEnabled();
    if (closed()) return "closed";
    if (!enabled) return "disabled";
    if (!setup) return "ready";
    const shared = await isTidalShared();
    if (closed()) return "closed";
    if (shared) return "shared";
    const available = await tidalStreamingService.isAvailable();
    if (closed()) return "closed";
    return available ? "ready" : "unavailable";
}

async function restore(userId: string, current: Current) {
    // The sidecar may outlive a failed disconnect. Require a saved grant too.
    const settings = await prisma.userSettings.findUnique({
        where: { userId },
        select: { tidalOAuthJson: true },
    });
    const stored = settings?.tidalOAuthJson;
    if (!current() || typeof stored !== "string" || !stored.trim())
        return false;
    const active = await tidalStreamingService
        .checkSidecarAuthStatus(userId, stored)
        .catch(() => false);
    if (!current()) return false;
    return active || tidalStreamingService.restoreOAuth(userId, stored);
}

async function restoreShared(current: Current) {
    const { restoreSharedTidalAccount } = await import("./tidalSharedAccount");
    return restoreSharedTidalAccount(current);
}

function connected(listener: string) {
    return credentials.ensure(listener, (current) =>
        listener === SHARED_TIDAL_LISTENER
            ? restoreShared(current)
            : restore(listener, current),
    );
}

/** Open the shared session and return its key, or null when it cannot serve listeners. */
export async function openSharedTidalSession(): Promise<string | null> {
    return (await connected(SHARED_TIDAL_LISTENER))
        ? SHARED_TIDAL_LISTENER
        : null;
}

/** Return the session key for this listener. Open the shared session first while it is in use. */
export async function openTidalListener(
    userId: string,
): Promise<string | null> {
    return (await isTidalShared()) ? openSharedTidalSession() : userId;
}

/**
 * Apply a changed sharing mode or admin sign-in. Pending shared reads stop and
 * the next request opens a session with the saved account.
 */
export async function resetSharedTidalSession(): Promise<void> {
    clearTidalSharingCache();
    tidalStreamingService.clearAccessCache();
    await credentials.clear(SHARED_TIDAL_LISTENER, () =>
        tidalStreamingService.clearAuth(SHARED_TIDAL_LISTENER),
    );
    credentials.invalidate(SHARED_TIDAL_LISTENER);
}

/** Report availability only. Listeners never learn which account is shared. */
async function sharedStatus() {
    const [enabled, available] = await Promise.all([
        tidalStreamingService.isEnabled(),
        tidalStreamingService.isAvailable(),
    ]);
    const authenticated =
        enabled && available && (await connected(SHARED_TIDAL_LISTENER));
    return {
        enabled,
        available,
        authenticated,
        credentialsConfigured: authenticated,
        sharedAccount: true,
    };
}

/** Return only status flags and ignore a retired connection, even on a delayed first lookup. */
export async function getTidalListenerStatus(userId: string) {
    if (await isTidalShared()) return sharedStatus();
    const availability = Promise.all([
        tidalStreamingService.isEnabled(),
        tidalStreamingService.isAvailable(),
    ]);
    const link = credentials.read(userId, async (current) => {
        const status = await tidalStreamingService.getAuthStatus(userId);
        if (!current() || !status.credentialsConfigured) return null;
        const [enabled, available] = await availability;
        const authenticated =
            enabled && available && current() && (await connected(userId));
        return { authenticated };
    });
    const [[enabled, available], active] = await Promise.all([
        availability,
        link,
    ]);
    return {
        enabled,
        available,
        authenticated: active?.authenticated ?? false,
        credentialsConfigured: active !== null,
        sharedAccount: false,
    };
}

/** A failed private request and health probe confirmed a sidecar outage. */
export class TidalUnavailableError extends Error {}

/** Probe only transport failures, including those normally mapped to empty matches. */
export async function tidalTransportUnavailable(error: unknown) {
    if (error instanceof TidalUnavailableError) return true;
    const { name, code, response, request } = asPlainObject(error);
    if (response || code === "ERR_CANCELED" || name === "AbortError")
        return false;
    if (
        name !== "TidalTransportError" &&
        !request &&
        !(
            typeof code === "string" &&
            /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOST|ENET|EPIPE|ERR_NETWORK)/.test(
                code,
            )
        )
    )
        return false;
    return !(await tidalStreamingService.isAvailable());
}

/**
 * Limit a private read to one session. Signal retirement and discard late
 * replies. The load must use the listener it receives, which is the shared
 * session while an admin shares the download account.
 */
export async function readTidalSession<T>(
    userId: string,
    ready: CheckAccess,
    load: (
        current: Current,
        retired: AbortSignal,
        listener: string,
    ) => Promise<T | null>,
    discard?: (value: T) => void,
) {
    const listener = await resolveTidalListener(userId);
    return credentials.read(
        listener,
        async (current, retired) => {
            if (!(await ready()) || !current()) return null;
            if (!(await connected(listener)) || !current()) return null;
            try {
                return await load(current, retired, listener);
            } catch (error) {
                if (!current()) return null;
                if (hasTidalStatus(error, 401))
                    credentials.invalidate(listener);
                throw error;
            }
        },
        discard,
    );
}

/** Drain older writes before clearing the saved grant and the sidecar session. */
export function clearTidalUserOAuth(userId: string) {
    return credentials.clear(userId, async () => {
        await prisma.userSettings.update({
            where: { userId },
            data: { tidalOAuthJson: null },
        });
        await tidalStreamingService.clearAuth(userId);
    });
}

async function install(userId: string, current: Current, oauthJson: string) {
    const tidalOAuthJson = encrypt(oauthJson);
    // Confirm retirement before storing a replacement. A failed clear must
    // leave the previous credential intact.
    await tidalStreamingService.clearAuth(userId, {
        requireConfirmation: true,
    });
    if (!current()) return false;
    await prisma.userSettings.upsert({
        where: { userId },
        update: { tidalOAuthJson },
        create: { userId, tidalOAuthJson },
    });
    if (!current()) return false;
    const restored = await tidalStreamingService.restoreOAuth(
        userId,
        tidalOAuthJson,
    );
    if (!current()) return false;
    if (!restored) throw new Error("TIDAL restore failed");
    return true;
}

/** Order a validated manual grant with device exchanges and disconnects. */
export function saveTidalOAuth(
    userId: string,
    oauthJson: string,
    ready: CheckAccess,
) {
    return credentials.authorizeWhen(userId, ready, (attempt) =>
        attempt.install((latest) => install(userId, latest, oauthJson)),
    );
}

type TidalOAuthPollResponse =
    | { status: "error"; error: string }
    | { status: "pending"; slowDown?: true }
    | {
          status: "success";
          username: string | undefined;
          country_code: string;
      };

/** A consumed or superseded code ends the polling attempt. */
export const failedTidalExchange = {
    status: "error",
    error: "TIDAL connection failed",
} as const;

/** Reserve the order before contacting the provider. Pending polls do not replace a grant. */
export function pollTidalOAuth(
    userId: string,
    deviceCode: string,
    ready: CheckAccess,
) {
    return credentials.authorizeWhen(userId, ready, (attempt) =>
        exchange(userId, attempt, deviceCode),
    );
}

async function exchange(
    userId: string,
    attempt: CredentialAttempt,
    deviceCode: string,
): Promise<TidalOAuthPollResponse> {
    if (!attempt.current()) return failedTidalExchange;
    const tokens = await tidalStreamingService.pollDeviceAuth(deviceCode);
    if (!attempt.current()) return failedTidalExchange;
    if (tokens === null || tokens === "slow_down") return tidalPollWait(tokens);
    const oauthJson = JSON.stringify({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        tidal_user_id: tokens.user_id,
        country_code: tokens.country_code,
        username: tokens.username,
    });
    try {
        const stored = await attempt.install((latest) =>
            install(userId, latest, oauthJson),
        );
        if (!stored) return failedTidalExchange;
    } catch {
        // A transport retry cannot repair a consumed device grant.
        authLog.error(
            "Device authentication could not install TIDAL credentials",
        );
        return failedTidalExchange;
    }
    return {
        status: "success",
        username: tokens.username,
        country_code: tokens.country_code,
    };
}
