/** Pure rules for saving finished provider plays. Reads nothing. */
import type { MusicRequest, SystemSettings } from "@prisma/client";
import type {
    SongSaveOutcome,
    SongSaveProvider,
} from "../../metrics/songSaveMetrics";

const FAILURE_PAUSE_MS = 24 * 60 * 60 * 1000;

/** Settings that decide whether a provider's plays are saved. */
export type SavePlaysSettings = Partial<
    Pick<
        SystemSettings,
        | "saveTidalPlays"
        | "saveYoutubePlays"
        | "tidalEnabled"
        | "tidalAccessToken"
        | "tidalRefreshToken"
        | "ytMusicEnabled"
    >
>;

/** Whether an admin turned on saving for this provider. */
export function isSavingRequested(
    provider: SongSaveProvider,
    settings: SavePlaysSettings | null,
): boolean {
    return provider === "tidal"
        ? settings?.saveTidalPlays === true
        : settings?.saveYoutubePlays === true;
}

/** Whether saving is on and the provider can download for the library. */
export function canSavePlays(
    provider: SongSaveProvider,
    settings: SavePlaysSettings | null,
): boolean {
    if (!isSavingRequested(provider, settings)) return false;
    return provider === "tidal"
        ? Boolean(
              settings?.tidalEnabled &&
              settings.tidalAccessToken &&
              settings.tidalRefreshToken,
          )
        : settings?.ytMusicEnabled === true;
}

/** An earlier automatic request for the same song, made for any listener. */
export type PriorSave = Pick<
    MusicRequest,
    "status" | "updatedAt" | "cooldownUntil"
>;

/**
 * Decide from earlier automatic requests. A song that was saved once stays
 * saved, so removing it from the library is final.
 */
export function priorSaveOutcome(
    requests: readonly PriorSave[],
    now: Date,
    cooldownsEnabled: boolean,
): SongSaveOutcome | null {
    const has = (matches: (request: PriorSave) => boolean) =>
        requests.some(matches);
    if (has(({ status }) => status === "approved" || status === "fulfilled"))
        return "already_saved";
    const failedAfter = now.getTime() - FAILURE_PAUSE_MS;
    if (
        has(
            ({ status, updatedAt }) =>
                status === "failed" && updatedAt.getTime() > failedAfter,
        )
    )
        return "recently_failed";
    // Turning cooldowns off also ends the ones that are already stored.
    return has(
        ({ status, cooldownUntil }) =>
            cooldownsEnabled &&
            status === "denied" &&
            cooldownUntil !== null &&
            cooldownUntil > now,
    )
        ? "declined"
        : null;
}
