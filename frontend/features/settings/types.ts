/**
 * Settings Types
 * Centralized type definitions for the settings feature
 */

export type Tab = "user" | "account" | "system";

/** Library download sources selectable as the primary preference. */
export type DownloadSource = "soulseek" | "lidarr" | "tidal" | "youtube";

/** Fallback behavior when the primary download source is unavailable. */
export type DownloadFallback = "none" | DownloadSource;

/** Preferences and profile metadata visible to a listener. */
export interface UserSettings {
    displayName?: string | null;
    hasProfilePicture?: boolean;
    playbackQuality: "original" | "high" | "medium" | "low";
    loudnessMode: "off" | "track" | "album" | "auto";
    shareOnlinePresence: boolean;
    shareListeningStatus: boolean;
    wifiOnly: boolean;
    offlineEnabled: boolean;
    maxCacheSizeMb: number;
    // YouTube Music (per-user)
    showYtMusicExplore: boolean;
    showTidalExplore: boolean;
    ytMusicQuality: "LOW" | "MEDIUM" | "HIGH" | "LOSSLESS";
    // Per-user TIDAL streaming
    tidalStreamingQuality: "LOW" | "HIGH" | "LOSSLESS" | "HI_RES_LOSSLESS";
}

export interface SystemSettings {
    // Lidarr
    lidarrEnabled: boolean;
    lidarrUrl: string;
    lidarrApiKey: string;
    // AI Services
    openaiEnabled: boolean;
    openaiApiKey: string;
    openaiModel: string;
    fanartEnabled: boolean;
    fanartApiKey: string;
    lastfmApiKey: string;
    // Audiobookshelf
    audiobookshelfEnabled: boolean;
    audiobookshelfUrl: string;
    audiobookshelfApiKey: string;
    /** The user who owns the API key. Only their progress goes to Audiobookshelf. */
    audiobookshelfProgressUserId: string | null;
    // Soulseek (direct connection via slsk-client)
    soulseekUsername: string;
    soulseekPassword: string;
    // TIDAL — token material never leaves the backend; tidalConnected
    // reports whether the admin download connection is established.
    tidalEnabled: boolean;
    tidalConnected: boolean;
    tidalUserId: string;
    tidalCountryCode: string;
    tidalQuality: "LOW" | "HIGH" | "LOSSLESS" | "HI_RES_LOSSLESS";
    tidalFileTemplate: string;
    /** Every user searches, browses and streams TIDAL through the admin account. */
    tidalStreamingUseInstanceAccount: boolean;
    /** Save each TIDAL song that a user finishes to the library. */
    saveTidalPlays: boolean;
    /** Let a lossless TIDAL copy replace a song downloaded from YouTube. */
    upgradeYoutubeSongs: boolean;
    // Storage
    musicPath: string;
    downloadPath: string;
    // Advanced
    transcodeCacheMaxGb: number;
    maxCacheSizeMb: number;
    autoSync: boolean;
    autoEnrichMetadata: boolean;
    libraryDeletionEnabled: boolean;
    audioAnalyzerWorkers: number;
    soulseekConcurrentDownloads: number;
    // Download Preferences
    downloadSource: DownloadSource;
    // Federation identity
    federationInstanceName: string | null;
    primaryFailureFallback: DownloadFallback;
    // Playback source priority (comma-separated provider order)
    playbackSourceOrder: string;
    // YouTube Music streaming (admin toggle + OAuth app credentials)
    ytMusicEnabled: boolean;
    ytMusicClientId: string;
    ytMusicClientSecret: string;
    /** Save each YouTube Music song that a user finishes to the library. */
    saveYoutubePlays: boolean;
    // UI
    showVersion: boolean;
}

export interface ApiKey {
    id: string;
    name: string;
    keyPreview?: string;
    createdAt: string;
    expiresAt: string;
    lastUsed?: string | null;
    lastUsedAt?: string | null;
}

/** Admin-facing user summary returned by the authentication API. */
export interface User {
    id: string;
    username: string;
    email: string | null;
    role: "user" | "admin";
    createdAt: string;
    /** Album requests of this user skip the admin review. */
    requestAutoApprove: boolean;
    /** Most requests that can be open at once; null for no limit. */
    requestOpenLimit: number | null;
    /** Most requests in 7 days; null keeps the server-wide daily cap. */
    requestWeeklyLimit: number | null;
    hasPassword: boolean;
    linkedProviders: string[];
}

export interface ConfirmModalConfig {
    title: string;
    message: string;
    confirmText: string;
    onConfirm: () => void;
}
