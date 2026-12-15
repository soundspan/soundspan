import {
    readMigratingStorageItem,
    writeMigratingStorageItem,
} from "./storage-migration";
import type { PlaybackStorageKeys } from "./playback-storage";

/** Resume only the active listener's matching track. */
export function readPersistedTrackPosition(
    keys: PlaybackStorageKeys,
    trackId: string,
): number {
    if (
        !trackId ||
        readMigratingStorageItem(keys.CURRENT_TIME_TRACK_ID) !== trackId
    )
        return 0;
    const seconds = Number(readMigratingStorageItem(keys.CURRENT_TIME));
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/** Persist a track position without overwriting any other listener's clock. */
export function saveTrackPosition(
    keys: PlaybackStorageKeys,
    trackId: string,
    seconds: number,
): void {
    if (!trackId || !Number.isFinite(seconds) || seconds < 0) return;
    writeMigratingStorageItem(keys.CURRENT_TIME, String(seconds));
    writeMigratingStorageItem(keys.CURRENT_TIME_TRACK_ID, trackId);
}

/** Start a user-selected track at the beginning. */
export function resetPersistedTrackStartPosition(
    keys: PlaybackStorageKeys,
    trackId: string,
): void {
    saveTrackPosition(keys, trackId, 0);
}
