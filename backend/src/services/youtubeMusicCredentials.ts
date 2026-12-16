import { config } from "../config";
import { prisma } from "../utils/db";
import { decrypt, encrypt } from "../utils/encryption";
import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import { coalesceInFlightByKey } from "../utils/singleflight";
import { buildSha256CacheKey } from "./cacheHelpers";
import { getHttpErrorStatus } from "./remoteProviders/response";
import { devicePollWait } from "./deviceAuth";
import {
    ListenerCredentials,
    type CredentialAttempt,
} from "./listenerCredentials";
import {
    ytMusicService,
    type YtMusicDeviceCodePollResult,
} from "./youtubeMusic";

const authLog = logger.child("YouTubeMusicAuth");
const credentials = new ListenerCredentials(
    Date.now,
    config.nodeEnv === "test" ? 0 : 1000,
);
// A committed grant can outlive a failed installation or cleanup. Do not
// accept an older live session until the saved grant has been restored.
const needsRestore = new Set<string>();
const pendingLinks = new Map<string, Promise<string | null>>();
type Current = () => boolean;
type ClientSettings = {
    ytMusicClientId?: string | null;
    ytMusicClientSecret?: string | null;
};

async function updateSidecar(
    userId: string,
    oauthJson: string,
    settings: ClientSettings | null | undefined,
) {
    await ytMusicService.restoreOAuthWithCredentials(
        userId,
        oauthJson,
        settings?.ytMusicClientId || undefined,
        settings?.ytMusicClientSecret || undefined,
    );
    needsRestore.delete(userId);
}

function savedLink(userId: string) {
    return coalesceInFlightByKey(pendingLinks, userId, async () => {
        const stored = await prisma.userSettings.findUnique({
            where: { userId },
            select: { ytMusicOAuthJson: true },
        });
        const value = stored?.ytMusicOAuthJson;
        return typeof value === "string" && value.trim() ? value : null;
    });
}

async function restore(
    userId: string,
    current: Current,
    link?: string,
): Promise<boolean> {
    const stored = link ?? (await savedLink(userId));
    if (!current()) return false;
    if (!stored) {
        needsRestore.delete(userId);
        return false;
    }
    const oauthJson = decrypt(stored);
    if (!oauthJson) return false;
    if (!needsRestore.has(userId)) {
        const status = await ytMusicService.getAuthStatus(userId);
        if (!current()) return false;
        if (status.authenticated) return true;
    }
    const settings = await getSystemSettings();
    if (!current()) return false;
    await updateSidecar(userId, oauthJson, settings);
    authLog.info("OAuth credentials restored");
    return current();
}

function connected(userId: string, link?: string) {
    return credentials.ensure(userId, (current) =>
        restore(userId, current, link),
    );
}

async function libraryLink(userId: string, current: Current) {
    try {
        const link = await savedLink(userId);
        if (!link || !current()) return null;
        return (await connected(userId, link)) && current() ? link : null;
    } catch {
        authLog.debug("Library credentials unavailable");
        return null;
    }
}

/** Bind private results to one saved grant. Recheck it even when reading a cache. */
export function readYtLibrary<T>(
    userId: string,
    load: (scope: string) => Promise<T>,
): Promise<T | null> {
    return credentials.read(userId, async (current) => {
        const link = await libraryLink(userId, current);
        if (!link || !current()) return null;
        const scope = buildSha256CacheKey({
            identity: JSON.stringify([userId, link]),
            length: 64,
        });
        const page = await load(scope);
        if (!current()) return null;
        return (await savedLink(userId)) === link ? page : null;
    });
}

/** Apply the administrator setting before looking up a listener. */
export async function isYtMusicEnabled(): Promise<boolean> {
    return (await getSystemSettings())?.ytMusicEnabled === true;
}

/** Content reads can use the public client when the listener has no usable link. */
export async function getUserIdOrPublic(userId: string): Promise<string> {
    try {
        if (await connected(userId)) return userId;
    } catch {
        authLog.debug("OAuth restore failed");
    }
    return "__public__";
}

/** Bind playback setup to one listener session. Retire late replies on disconnect. */
export function readYtPlayback<T>(
    userId: string,
    ready: () => Promise<boolean>,
    load: (identity: string, current: Current) => Promise<T | null>,
    discard?: (result: T) => void,
) {
    return credentials.read(
        userId,
        async (current) => {
            if (!(await ready()) || !current()) return null;
            const identity = await getUserIdOrPublic(userId);
            if (!current()) return null;
            try {
                return await load(identity, current);
            } catch (error) {
                if (!current()) return null;
                if (identity === userId && getHttpErrorStatus(error) === 401)
                    credentials.invalidate(userId);
                throw error;
            }
        },
        discard,
    );
}

/** Ignore late status results if the listener disconnected or replaced the session. */
export function getYtOAuthStatus(userId: string) {
    return credentials.run(userId, async (current) => {
        if (!(await connected(userId)) || !current())
            return { authenticated: false };
        const status = await ytMusicService.getAuthStatus(userId);
        if (!current()) return { authenticated: false };
        if (!status.authenticated) credentials.invalidate(userId);
        return status;
    });
}

/** Recheck this listener on the next request after an upstream 401. */
export function invalidateYtOAuth(userId: string): void {
    credentials.invalidate(userId);
}

async function storeCredential(
    userId: string,
    ytMusicOAuthJson: string | null,
) {
    pendingLinks.delete(userId);
    await prisma.userSettings.upsert({
        where: { userId },
        create: { userId, ytMusicOAuthJson },
        update: { ytMusicOAuthJson },
    });
}

/** Drain older work before revoking the saved grant and clearing the live session. */
export function clearYtUserOAuth(userId: string) {
    return credentials.clear(userId, async () => {
        await storeCredential(userId, null);
        needsRestore.delete(userId);
        await ytMusicService.clearAuth(userId);
    });
}

async function install(
    userId: string,
    current: Current,
    oauthJson: string,
    client?: ClientSettings,
) {
    const settings = client ?? (await getSystemSettings());
    if (!current()) return false;
    const encrypted = encrypt(oauthJson);
    // The database can commit before the client receives a transport error.
    // Reconcile from the saved row after any ambiguous write.
    needsRestore.add(userId);
    await storeCredential(userId, encrypted);
    if (!current()) return false;
    try {
        await updateSidecar(userId, oauthJson, settings);
        return current();
    } catch {
        if (current()) await ytMusicService.clearAuth(userId);
        throw new Error("YouTube Music credential installation failed");
    }
}

/** Manual saves reserve their order before any asynchronous settings reads. */
export function saveYtOAuth(userId: string, oauthJson: string) {
    return credentials.authorize(userId, (attempt) =>
        attempt.install((latest) => install(userId, latest, oauthJson)),
    );
}

function devicePollResponse(result: YtMusicDeviceCodePollResult) {
    if (result.status === "pending")
        return devicePollWait(result.error ?? null);
    if (result.status === "error")
        return {
            status: "error",
            error: "Device authorization failed",
        } as const;
    return { status: "success", error: null } as const;
}

/** Exchange without a listener binding. Install only after encrypted storage succeeds. */
export function pollYtOAuth(userId: string, deviceCode: string) {
    return credentials.authorize(userId, (attempt) =>
        exchange(userId, attempt, deviceCode),
    );
}

async function exchange(
    userId: string,
    attempt: CredentialAttempt,
    deviceCode: string,
) {
    const settings = await getSystemSettings();
    if (!settings?.ytMusicClientId || !settings.ytMusicClientSecret)
        return null;
    if (!attempt.current()) return devicePollResponse({ status: "error" });
    const result = await ytMusicService.pollDeviceAuth(
        settings.ytMusicClientId,
        settings.ytMusicClientSecret,
        deviceCode,
    );
    if (!attempt.current()) return devicePollResponse({ status: "error" });
    if (result.status !== "success") return devicePollResponse(result);
    try {
        const stored = await attempt.install((latest) =>
            install(userId, latest, result.oauth_json, settings),
        );
        if (!stored) return devicePollResponse({ status: "error" });
    } catch {
        // Replaying a consumed Google device code cannot repair a failed save.
        authLog.error("Failed to store device credentials");
        return devicePollResponse({ status: "error" });
    }
    authLog.info("Device sign-in completed");
    return devicePollResponse(result);
}
