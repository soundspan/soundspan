import type { UserSettings } from "@/features/settings/types";
import { isApiRecord } from "./responseFields";

/** A listener can also submit an individual preference from the system settings screen. */
export type SettingsUpdate = Partial<Omit<UserSettings, "hasProfilePicture">>;

function invalid(): never {
    throw new Error("Invalid listener settings");
}

function flag(value: unknown) {
    if (typeof value !== "boolean") invalid();
    return value;
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T {
    const selected = options.find((item) => item === value);
    if (selected === undefined) invalid();
    return selected;
}

function readPreferences(row: Record<string, unknown>) {
    const { maxCacheSizeMb } = row;
    if (
        typeof maxCacheSizeMb !== "number" ||
        !Number.isSafeInteger(maxCacheSizeMb) ||
        maxCacheSizeMb < 0
    )
        invalid();
    return {
        playbackQuality: oneOf(row.playbackQuality, [
            "original",
            "high",
            "medium",
            "low",
        ]),
        // Mirror the migration and the player for servers that omit this setting.
        loudnessMode: oneOf(
            row.loudnessMode === undefined ? "auto" : row.loudnessMode,
            ["off", "track", "album", "auto"],
        ),
        shareOnlinePresence: flag(row.shareOnlinePresence),
        shareListeningStatus: flag(row.shareListeningStatus),
        wifiOnly: flag(row.wifiOnly),
        offlineEnabled: flag(row.offlineEnabled),
        maxCacheSizeMb,
        showTidalExplore:
            row.showTidalExplore === undefined || flag(row.showTidalExplore),
        showYtMusicExplore:
            row.showYtMusicExplore === undefined ||
            flag(row.showYtMusicExplore),
        ytMusicQuality: oneOf(row.ytMusicQuality, [
            "LOW",
            "MEDIUM",
            "HIGH",
            "LOSSLESS",
        ]),
        tidalStreamingQuality: oneOf(row.tidalStreamingQuality, [
            "LOW",
            "HIGH",
            "LOSSLESS",
            "HI_RES_LOSSLESS",
        ]),
    };
}

/** Match the settings route and discard any private fields returned by an older server. */
export function readListenerSettings(
    input: unknown,
): UserSettings & { userId: string } {
    if (!isApiRecord(input)) invalid();
    const { userId, displayName, hasProfilePicture } = input;
    if (typeof userId !== "string" || !userId.trim()) invalid();
    if (
        displayName !== undefined &&
        displayName !== null &&
        typeof displayName !== "string"
    )
        invalid();
    return {
        ...readPreferences(input),
        userId,
        ...(displayName === undefined ? {} : { displayName }),
        ...(hasProfilePicture === undefined
            ? {}
            : { hasProfilePicture: flag(hasProfilePicture) }),
    };
}

/** Select writable fields explicitly, even if the caller holds a full settings response. */
export function writableSettings(settings: SettingsUpdate): SettingsUpdate {
    return {
        displayName: settings.displayName,
        playbackQuality: settings.playbackQuality,
        loudnessMode: settings.loudnessMode,
        shareOnlinePresence: settings.shareOnlinePresence,
        shareListeningStatus: settings.shareListeningStatus,
        wifiOnly: settings.wifiOnly,
        offlineEnabled: settings.offlineEnabled,
        maxCacheSizeMb: settings.maxCacheSizeMb,
        showTidalExplore: settings.showTidalExplore,
        showYtMusicExplore: settings.showYtMusicExplore,
        ytMusicQuality: settings.ytMusicQuality,
        tidalStreamingQuality: settings.tidalStreamingQuality,
    };
}
