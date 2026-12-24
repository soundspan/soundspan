import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { cachedSingleflight } from "../utils/singleflight";

const log = logger.child("TidalSharing");
const SHARING_CACHE_TTL_MS = 30_000;

/**
 * Session key for the admin TIDAL account while every listener shares it.
 * Listener IDs are cuids, so no account can own this key.
 */
export const SHARED_TIDAL_LISTENER = "shared-tidal-account";

/** System settings columns that decide whether listeners share the admin account. */
export const tidalSharingSelect = {
    tidalEnabled: true,
    tidalStreamingUseInstanceAccount: true,
} as const;

interface TidalSharingSettings {
    tidalEnabled?: boolean | null;
    tidalStreamingUseInstanceAccount?: boolean | null;
}

/** Report whether these system settings put every listener on the admin account. */
export function sharesTidalAccount(
    settings: TidalSharingSettings | null | undefined,
): boolean {
    return (
        settings?.tidalEnabled === true &&
        settings.tidalStreamingUseInstanceAccount === true
    );
}

const loadSharing = cachedSingleflight(async () => {
    const settings = await prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: tidalSharingSelect,
    });
    return sharesTidalAccount(settings);
}, SHARING_CACHE_TTL_MS);

/**
 * Read the sharing mode. A failed lookup throws, because a guess could put the
 * request on the wrong account.
 */
export async function isTidalShared(): Promise<boolean> {
    try {
        return await loadSharing();
    } catch {
        log.warn("Could not read the TIDAL sharing mode");
        throw new Error("TIDAL sharing mode is unavailable");
    }
}

/** Read the sharing mode again on the next request. */
export function clearTidalSharingCache(): void {
    loadSharing.clear();
}

/** Return the session that serves this listener's TIDAL requests. */
export async function resolveTidalListener(userId: string): Promise<string> {
    return (await isTidalShared()) ? SHARED_TIDAL_LISTENER : userId;
}

// TIDAL has no 192 kbps tier. HI_RES_LOSSLESS plays the best quality that TIDAL
// has for a song, so Original also covers songs that are only lossless.
const qualityByPlaybackQuality = new Map([
    ["original", "HI_RES_LOSSLESS"],
    ["high", "HIGH"],
    ["medium", "HIGH"],
    ["low", "LOW"],
]);

/** Map the Playback quality setting to a TIDAL tier for the shared account. */
export function sharedTidalQuality(
    playbackQuality: string | null | undefined,
): string {
    return qualityByPlaybackQuality.get(playbackQuality ?? "") ?? "HIGH";
}
