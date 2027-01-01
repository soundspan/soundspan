import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { api } from "@/lib/api";
import { hasApiErrorStatus } from "@/lib/api/core";
import {
    useForgetCatalogResults,
    useRefreshProviderStatus,
} from "@/hooks/useProviderStatus";
import { useRefreshTidalStatus } from "@/hooks/useTidalStatus";
import { useAuth } from "@/lib/auth-context";
import { createFrontendLogger } from "@/lib/logger";
import { SystemSettings } from "../types";
import {
    buildForm,
    differs,
    editsAfterSave,
    settingsToSend,
    storedBySignIn,
    type SettingKey,
} from "./settingsChanges";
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

/** Services that the restart notice names after a change of these settings. */
const RESTARTED_SERVICES: readonly [string, readonly SettingKey[]][] = [
    ["Lidarr", ["lidarrEnabled", "lidarrUrl", "lidarrApiKey"]],
    ["Soulseek", ["soulseekUsername", "soulseekPassword"]],
    [
        "Audiobookshelf",
        ["audiobookshelfEnabled", "audiobookshelfUrl", "audiobookshelfApiKey"],
    ],
    ["TIDAL", ["tidalEnabled"]],
];

/** Turn null into an empty string for the text fields of the page. */
function sanitizeSettings(settings: Record<string, unknown>): SystemSettings {
    const sanitized = Object.entries(settings).map(([key, value]) => {
        const isText =
            typeof defaultSystemSettings[key as SettingKey] === "string";
        return [key, value === null && isText ? "" : value];
    });
    return Object.fromEntries(sanitized) as SystemSettings;
}

/** Read the stored settings, and the cache size of this user. */
async function fetchSettings(): Promise<SystemSettings> {
    const [system, { maxCacheSizeMb }] = await Promise.all([
        api.getSystemSettings(),
        api.getSettings(),
    ]);
    return { ...sanitizeSettings(system), maxCacheSizeMb };
}

/** The stored settings that the page knows, and the edits of this admin. */
interface SettingsDraft {
    saved: SystemSettings;
    edits: Partial<SystemSettings>;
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
    const [draft, setDraft] = useState<SettingsDraft | null>(null);
    const systemSettings = useMemo(
        () => draft && buildForm(draft.saved, draft.edits),
        [draft],
    );
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [changedServices, setChangedServices] = useState<string[]>([]);
    const [loadError, setLoadError] = useState(false);
    const lastLoadAttemptAtRef = useRef(0);
    // Settings that a failed request can have stored.
    const unclearRef = useRef(new Set<SettingKey>());

    const isAdmin = user?.role === "admin";

    const loadSystemSettings = useCallback(
        async (options?: { background?: boolean }) => {
            const isBackground = options?.background === true;
            try {
                lastLoadAttemptAtRef.current = Date.now();
                if (!isBackground) {
                    setIsLoading(true);
                }
                const saved = await fetchSettings();
                setDraft({ saved, edits: {} });
                unclearRef.current.clear();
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

    /** Drop what the browser knows about a provider that this save changed. */
    const refreshChangedProviders = (changes: Partial<SystemSettings>) => {
        if (
            "tidalStreamingUseInstanceAccount" in changes ||
            "tidalEnabled" in changes ||
            // Another country has another catalog.
            "tidalCountryCode" in changes
        )
            refreshTidalStatus();
        if ("ytMusicEnabled" in changes) refreshYouTubeStatus();
        if ("lastfmApiKey" in changes) forgetCatalogResults();
    };

    const storeSaved = (saved: Partial<SystemSettings>) =>
        setDraft(
            (current) =>
                current && {
                    ...current,
                    saved: { ...current.saved, ...saved },
                },
        );

    /** Note what a failed request can have stored. A refused one (400) stored nothing. */
    const noteFailure = (
        error: unknown,
        saved: SystemSettings,
        sent: Partial<SystemSettings>,
    ) => {
        if (hasApiErrorStatus(error, 400)) return;
        for (const key of Object.keys(sent) as SettingKey[])
            if (sent[key] !== saved[key]) unclearRef.current.add(key);
    };

    /**
     * Send the changes. The cache size belongs to this user and has its own
     * route. It goes first, so that its failure leaves the server settings
     * untouched. A save without any change still reaches the server, because
     * it repairs the Lidarr webhook.
     */
    const sendChanges = async (
        saved: SystemSettings,
        { maxCacheSizeMb, ...system }: Partial<SystemSettings>,
    ) => {
        const hasCacheSize = maxCacheSizeMb !== undefined;
        if (hasCacheSize) {
            await api.updateSettings({ maxCacheSizeMb }).catch((error) => {
                noteFailure(error, saved, { maxCacheSizeMb });
                throw error;
            });
            unclearRef.current.delete("maxCacheSizeMb");
            storeSaved({ maxCacheSizeMb });
        }
        if (hasCacheSize && Object.keys(system).length === 0) return;
        await api.updateSystemSettings(system).catch((error) => {
            noteFailure(error, saved, system);
            throw error;
        });
    };

    const saveDraft = async ({ saved, edits }: SettingsDraft) => {
        const form = buildForm(saved, edits);
        const changes = settingsToSend(saved, form, unclearRef.current);
        await sendChanges(saved, changes);

        unclearRef.current.clear();
        refreshChangedProviders(changes);
        setDraft(
            (current) =>
                current && {
                    saved: {
                        ...current.saved,
                        tidalConnected: form.tidalConnected,
                        ...changes,
                    },
                    edits: editsAfterSave(current.edits, edits),
                },
        );
        return RESTARTED_SERVICES.filter(([, keys]) =>
            differs(keys, saved, form),
        ).map(([service]) => service);
    };

    const saveSystemSettings = async () => {
        // Guard: never save if settings were never loaded from the DB.
        // This prevents frontend defaults from overwriting real values.
        if (!draft) {
            throw new Error(
                "Cannot save — settings have not been loaded from the server yet.",
            );
        }

        try {
            setIsSaving(true);
            const changed = await saveDraft(draft);
            setChangedServices(changed);
            return changed; // Return changed services
        } catch (error) {
            logger.error("Failed to save system settings", { error });
            throw error; // Caller handles the error display
        } finally {
            setIsSaving(false);
        }
    };

    /** Check whether the next save can turn Audiobookshelf off. */
    const turnsAudiobookshelfOff = () =>
        draft !== null &&
        settingsToSend(
            draft.saved,
            buildForm(draft.saved, draft.edits),
            unclearRef.current,
        ).audiobookshelfEnabled === false;

    const updateSystemSettings = (updates: Partial<SystemSettings>) => {
        const known = Object.fromEntries(
            Object.entries(updates).filter(([, value]) => value !== undefined),
        );
        setDraft(
            (current) =>
                current && {
                    saved: { ...current.saved, ...storedBySignIn(known) },
                    edits: { ...current.edits, ...known },
                },
        );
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
        updateSystemSettings,
        saveSystemSettings,
        turnsAudiobookshelfOff,
        testService,
        loadSystemSettings,
        loadError,
    };
}
