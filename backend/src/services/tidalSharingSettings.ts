import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { withTimeout } from "../utils/withTimeout";
import { sharesTidalAccount, tidalSharingSelect } from "./tidalSharing";

const log = logger.child("TidalSharing");
// The admin page gives up on a save after 15 seconds.
const RESTART_WAIT_MS = 5_000;

interface SharingUpdate {
    tidalEnabled?: boolean;
    tidalCountryCode?: string | null;
    tidalStreamingUseInstanceAccount?: boolean;
}

/** Read the saved TIDAL sharing columns. Return null when the update does not touch them. */
export async function readTidalSharingSettings(update: SharingUpdate) {
    if (
        update.tidalEnabled === undefined &&
        update.tidalCountryCode === undefined &&
        update.tidalStreamingUseInstanceAccount === undefined
    )
        return null;
    const saved = await prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: {
            ...tidalSharingSelect,
            tidalCountryCode: true,
            tidalAccessToken: true,
            tidalRefreshToken: true,
        },
    });
    return {
        ...saved,
        connected: Boolean(saved?.tidalAccessToken && saved.tidalRefreshToken),
    };
}

type SavedSharing = Awaited<ReturnType<typeof readTidalSharingSettings>>;

/** Refuse to turn sharing on without an account. A saved choice never blocks other settings. */
export function lacksSharedTidalAccount(
    update: SharingUpdate,
    saved: SavedSharing,
): boolean {
    return (
        update.tidalStreamingUseInstanceAccount === true &&
        saved?.tidalStreamingUseInstanceAccount !== true &&
        saved?.connected !== true
    );
}

/** Restart the shared session when a save changes who uses it or its country. */
export async function applyTidalSharingSettings(
    previous: SavedSharing,
    next: SharingUpdate,
): Promise<void> {
    if (!previous) return;
    if (previous.tidalEnabled !== next.tidalEnabled) await clearTidalAccess();
    const shared = sharesTidalAccount(next);
    const moved = shared && previous.tidalCountryCode !== next.tidalCountryCode;
    if (shared === sharesTidalAccount(previous) && !moved) return;
    await restartSharedTidalSession();
}

async function clearTidalAccess(): Promise<void> {
    const { tidalStreamingService } = await import("./tidalStreaming");
    tidalStreamingService.clearAccessCache();
}

/**
 * Restart the shared session. The settings are already saved, so report a
 * failure in the log only. Pending shared reads stop at once. A slow sidecar
 * finishes the restart after the admin gets the reply.
 */
export async function restartSharedTidalSession(): Promise<void> {
    try {
        const { resetSharedTidalSession } = await import("./tidalCredentials");
        await withTimeout(
            resetSharedTidalSession,
            RESTART_WAIT_MS,
            "Shared TIDAL session restart",
            log,
        );
    } catch {
        log.warn("Could not restart the shared TIDAL session");
    }
}
