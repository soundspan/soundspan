import { useState, useEffect, useCallback, useRef } from "react";
import { api } from "@/lib/api";
import {
    useForgetCatalogResults,
    useRefreshProviderStatus,
} from "@/hooks/useProviderStatus";
import { useRefreshTidalStatus } from "@/hooks/useTidalStatus";
import { useAuth } from "@/lib/auth-context";
import { createFrontendLogger } from "@/lib/logger";
import { SystemSettings } from "../types";
import { shouldRetryFailedSettingsLoad } from "./settingsHydration";

const logger = createFrontendLogger("Settings.useSystemSettings");

const defaultSystemSettings: SystemSettings = {
    lidarrEnabled: false,
    lidarrUrl: "http://localhost:8686",
    lidarrApiKey: "",
    openaiEnabled: false,
    openaiApiKey: "",
    openaiModel: "gpt-4",
    fanartEnabled: false,
    fanartApiKey: "",
    lastfmApiKey: "",
    audiobookshelfEnabled: false,
    audiobookshelfUrl: "http://localhost:13378",
    audiobookshelfApiKey: "",
    audiobookshelfProgressUserId: null,
    soulseekUsername: "",
    soulseekPassword: "",
    tidalEnabled: false,
    tidalConnected: false,
    tidalUserId: "",
    tidalCountryCode: "US",
    tidalQuality: "HIGH",
    tidalFileTemplate:
        "{album.artist}/{album.title}/{item.number:02d}. {item.title}",
    tidalStreamingUseInstanceAccount: false,
    saveTidalPlays: false,
    upgradeYoutubeSongs: true,
    musicPath: "/music",
    downloadPath: "/downloads",
    transcodeCacheMaxGb: 10,
    maxCacheSizeMb: 10240,
    autoSync: true,
    autoEnrichMetadata: true,
    libraryDeletionEnabled: false,
    audioAnalyzerWorkers: 2,
    soulseekConcurrentDownloads: 4,
    // Download preferences
    downloadSource: "soulseek",
    federationInstanceName: null,
    playbackSourceOrder: "library,peers,tidal,ytmusic",
    primaryFailureFallback: "none",
    // YouTube Music streaming
    ytMusicEnabled: false,
    ytMusicClientId: "",
    ytMusicClientSecret: "",
    saveYoutubePlays: false,
    // UI
    showVersion: false,
};

/**
 * Groups of settings that a save sends only after this admin edited one of
 * them. An older form must not turn sharing on again after another admin turned
 * it off. It must not pair an old Audiobookshelf key with a new user either.
 * The Audiobookshelf switch is its own group: turning it off deletes audiobook
 * progress, and a switch must not bring back an old server, key or user.
 */
const SENT_WHEN_EDITED = {
    tidalSharing: ["tidalStreamingUseInstanceAccount"],
    audiobookshelfSwitch: ["audiobookshelfEnabled"],
    audiobookshelfAccount: [
        "audiobookshelfUrl",
        "audiobookshelfApiKey",
        "audiobookshelfProgressUserId",
    ],
} as const satisfies Record<string, readonly (keyof SystemSettings)[]>;
type GuardedGroup = keyof typeof SENT_WHEN_EDITED;
type EditedSettings = ReadonlySet<keyof SystemSettings>;
const GUARDED_GROUPS = Object.keys(SENT_WHEN_EDITED) as GuardedGroup[];

/**
 * An edit sends its whole group. Without a key in the form there is no account
 * to keep together: the server and key can come from the environment, and the
 * unedited fields would replace them in a synchronized .env file.
 */
function sendsWholeGroup(
    group: GuardedGroup,
    settings: SystemSettings,
    edited: EditedSettings,
): boolean {
    if (group === "audiobookshelfAccount" && !settings.audiobookshelfApiKey)
        return false;
    return SENT_WHEN_EDITED[group].some((key) => edited.has(key));
}

function withoutUnedited(
    settings: SystemSettings,
    edited: EditedSettings,
): Partial<SystemSettings> {
    const sent: Partial<SystemSettings> = { ...settings };
    for (const group of GUARDED_GROUPS) {
        if (sendsWholeGroup(group, settings, edited)) continue;
        for (const key of SENT_WHEN_EDITED[group])
            if (!edited.has(key)) delete sent[key];
    }
    return sent;
}

/**
 * Executes useSystemSettings.
 */
export function useSystemSettings() {
    const { isAuthenticated, user } = useAuth();
    const refreshTidalStatus = useRefreshTidalStatus();
    const refreshYouTubeStatus = useRefreshProviderStatus("youtube");
    const forgetCatalogResults = useForgetCatalogResults();
    // Initialize as null — settings are only valid once loaded from the DB.
    // This prevents stale frontend defaults from being saved over real values
    // if the API call fails.
    const [systemSettings, setSystemSettings] = useState<SystemSettings | null>(
        null,
    );
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [changedServices, setChangedServices] = useState<string[]>([]);
    const [originalSettings, setOriginalSettings] =
        useState<SystemSettings | null>(null);
    const [loadError, setLoadError] = useState(false);
    const lastLoadAttemptAtRef = useRef(0);
    // Edited settings that no save has sent successfully yet.
    const unsentEditsRef = useRef(new Set<keyof SystemSettings>());

    const isAdmin = user?.role === "admin";

    const loadSystemSettings = useCallback(
        async (options?: { background?: boolean }) => {
            const isBackground = options?.background === true;
            try {
                lastLoadAttemptAtRef.current = Date.now();
                if (!isBackground) {
                    setIsLoading(true);
                }
                const [sysData, userData] = await Promise.all([
                    api.getSystemSettings(),
                    api.getSettings(),
                ]);

                // Sanitize null values to empty strings for controlled inputs
                const sanitizeSettings = (
                    settings: Record<string, unknown>,
                ): SystemSettings => {
                    const sanitized: Record<string, unknown> = {};
                    for (const key in settings) {
                        const value = settings[key];
                        // Convert null to empty string for string fields
                        if (
                            value === null &&
                            typeof defaultSystemSettings[
                                key as keyof SystemSettings
                            ] === "string"
                        ) {
                            sanitized[key] = "";
                        } else {
                            sanitized[key] = value;
                        }
                    }
                    return sanitized as unknown as SystemSettings;
                };

                const combinedSettings = {
                    ...sanitizeSettings(sysData),
                    maxCacheSizeMb: userData.maxCacheSizeMb,
                };

                setSystemSettings(combinedSettings);
                setOriginalSettings(combinedSettings);
                setLoadError(false);
            } catch (error) {
                logger.error("Failed to load system settings", { error });
                setLoadError(true);
            } finally {
                if (!isBackground) {
                    setIsLoading(false);
                }
            }
        },
        [],
    );

    useEffect(() => {
        if (isAuthenticated && isAdmin) {
            void loadSystemSettings();
            return;
        }
        setIsLoading(false);
        setLoadError(false);
    }, [isAuthenticated, isAdmin, loadSystemSettings]);

    useEffect(() => {
        if (!isAuthenticated || !isAdmin) return;
        if (typeof window === "undefined" || typeof document === "undefined") {
            return;
        }

        const maybeRetryLoad = () => {
            if (document.hidden) return;
            if (
                shouldRetryFailedSettingsLoad(
                    loadError,
                    lastLoadAttemptAtRef.current,
                )
            ) {
                void loadSystemSettings({ background: true });
            }
        };

        window.addEventListener("focus", maybeRetryLoad);
        window.addEventListener("online", maybeRetryLoad);
        document.addEventListener("visibilitychange", maybeRetryLoad);

        return () => {
            window.removeEventListener("focus", maybeRetryLoad);
            window.removeEventListener("online", maybeRetryLoad);
            document.removeEventListener("visibilitychange", maybeRetryLoad);
        };
    }, [isAuthenticated, isAdmin, loadError, loadSystemSettings]);

    const saveSystemSettings = async (
        settingsToSave: SystemSettings,
        _showToast = false,
    ) => {
        // Guard: never save if settings were never loaded from the DB.
        // This prevents frontend defaults from overwriting real values.
        if (!originalSettings) {
            throw new Error(
                "Cannot save — settings have not been loaded from the server yet.",
            );
        }

        try {
            setIsSaving(true);

            // Save system settings
            const edited = unsentEditsRef.current;
            unsentEditsRef.current = new Set();
            const sharingEdited = edited.has(
                "tidalStreamingUseInstanceAccount",
            );
            try {
                await api.updateSystemSettings(
                    withoutUnedited(settingsToSave, edited),
                );
            } catch (error) {
                // The request can still have changed them. Send them again.
                for (const key of edited) unsentEditsRef.current.add(key);
                throw error;
            }
            // The next request can fail. This change is already in effect.
            if (
                sharingEdited ||
                originalSettings.tidalEnabled !== settingsToSave.tidalEnabled ||
                // Another country has another catalog.
                originalSettings.tidalCountryCode !==
                    settingsToSave.tidalCountryCode
            )
                refreshTidalStatus();
            if (
                originalSettings.ytMusicEnabled !==
                settingsToSave.ytMusicEnabled
            )
                refreshYouTubeStatus();
            if (originalSettings.lastfmApiKey !== settingsToSave.lastfmApiKey)
                forgetCatalogResults();

            // Also save user cache setting
            await api.updateSettings({
                maxCacheSizeMb: settingsToSave.maxCacheSizeMb,
            });

            // Determine which services changed
            const changed: string[] = [];
            if (
                originalSettings.lidarrEnabled !==
                    settingsToSave.lidarrEnabled ||
                originalSettings.lidarrUrl !== settingsToSave.lidarrUrl ||
                originalSettings.lidarrApiKey !== settingsToSave.lidarrApiKey
            ) {
                changed.push("Lidarr");
            }
            if (
                originalSettings.soulseekUsername !==
                    settingsToSave.soulseekUsername ||
                originalSettings.soulseekPassword !==
                    settingsToSave.soulseekPassword
            ) {
                changed.push("Soulseek");
            }
            if (
                originalSettings.audiobookshelfEnabled !==
                    settingsToSave.audiobookshelfEnabled ||
                originalSettings.audiobookshelfUrl !==
                    settingsToSave.audiobookshelfUrl ||
                originalSettings.audiobookshelfApiKey !==
                    settingsToSave.audiobookshelfApiKey
            ) {
                changed.push("Audiobookshelf");
            }
            if (originalSettings.tidalEnabled !== settingsToSave.tidalEnabled) {
                changed.push("TIDAL");
            }

            setChangedServices(changed);
            setOriginalSettings(settingsToSave);

            return changed; // Return changed services
        } catch (error) {
            logger.error("Failed to save system settings", { error });
            throw error; // Caller handles the error display
        } finally {
            setIsSaving(false);
        }
    };

    const updateSystemSettings = (updates: Partial<SystemSettings>) => {
        for (const key of Object.keys(updates) as (keyof SystemSettings)[])
            if (updates[key] !== undefined) unsentEditsRef.current.add(key);
        setSystemSettings((prev) => (prev ? { ...prev, ...updates } : null));
    };

    /**
     * Test a service connection
     * Returns { success: true, version?: string } or { success: false, error: string }
     * Caller handles displaying the result inline
     */
    const testService = async (
        service: string,
    ): Promise<{
        success: boolean;
        version?: string;
        needsPro?: boolean;
        error?: string;
    }> => {
        if (!systemSettings) {
            return {
                success: false,
                error: "Settings have not been loaded yet.",
            };
        }
        try {
            let result;
            switch (service) {
                case "lidarr":
                    result = await api.testLidarr(
                        systemSettings.lidarrUrl,
                        systemSettings.lidarrApiKey,
                    );
                    break;
                case "openai":
                    result = await api.testOpenai(
                        systemSettings.openaiApiKey,
                        systemSettings.openaiModel,
                    );
                    break;
                case "fanart":
                    result = await api.testFanart(systemSettings.fanartApiKey);
                    break;
                case "lastfm":
                    result = await api.testLastfm(systemSettings.lastfmApiKey);
                    break;
                case "audiobookshelf":
                    result = await api.testAudiobookshelf(
                        systemSettings.audiobookshelfUrl,
                        systemSettings.audiobookshelfApiKey,
                    );
                    break;
                case "soulseek":
                    result = await api.testSoulseek(
                        systemSettings.soulseekUsername,
                        systemSettings.soulseekPassword,
                    );
                    break;
                case "tidal":
                    result = await api.testTidal();
                    break;
                default:
                    throw new Error(`Unknown service: ${service}`);
            }

            return {
                success: true,
                version: result?.version,
                needsPro: result?.needsPro === true,
            };
        } catch (error: unknown) {
            logger.error("Failed to test service", { service, error });
            return {
                success: false,
                error:
                    error instanceof Error
                        ? error.message
                        : `Failed to connect`,
            };
        }
    };

    return {
        systemSettings,
        isLoading,
        isSaving,
        changedServices,
        setSystemSettings,
        updateSystemSettings,
        saveSystemSettings,
        testService,
        loadSystemSettings,
        loadError,
    };
}
