"use client";

import { useEffect } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import {
    useSettingsData,
    useSettingsEditor,
} from "@/features/settings/hooks/useSettingsData";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { InlineStatus } from "@/components/ui/InlineStatus";
import { SettingsLayout, SidebarItem } from "@/features/settings/components/ui";

// Section components
import { AccountSection } from "@/features/settings/components/sections/AccountSection";
import { SignInSecuritySection } from "@/features/settings/components/sections/SignInSecuritySection";
import { SocialSection } from "@/features/settings/components/sections/SocialSection";
import { PlaybackSection } from "@/features/settings/components/sections/PlaybackSection";
import { useTidalStatus } from "@/hooks/useTidalStatus";
import { IntegrationsSection } from "@/features/settings/components/sections/IntegrationsSection";

// Define sidebar items
const sidebarItems: SidebarItem[] = [
    { id: "account", label: "Account" },
    { id: "sign-in-security", label: "Sign-in & Security" },
    { id: "social", label: "Social" },
    { id: "history", label: "History & Personalization" },
    { id: "playback", label: "Playback" },
    { id: "scrobbling", label: "Scrobbling" },
    { id: "integrations", label: "Integrations" },
    { id: "api-keys", label: "API Keys" },
];

function renderSectionFallback() {
    return (
        <div className="flex items-center justify-center py-8">
            <GradientSpinner size="sm" />
        </div>
    );
}

const ScrobblingSection = dynamic(
    () =>
        import("@/features/settings/components/sections/ScrobblingSection").then(
            (mod) => mod.ScrobblingSection,
        ),
    { loading: renderSectionFallback },
);

const PlaybackHistorySection = dynamic(
    () =>
        import("@/features/settings/components/sections/PlaybackHistorySection").then(
            (mod) => mod.PlaybackHistorySection,
        ),
    { loading: renderSectionFallback },
);

const APIKeysSection = dynamic(
    () =>
        import("@/features/settings/components/sections/APIKeysSection").then(
            (mod) => mod.APIKeysSection,
        ),
    { loading: renderSectionFallback },
);

type Source = ReturnType<typeof useSettingsData>;
type Editor = ReturnType<typeof useSettingsEditor>;

function LoadingSettings() {
    return (
        <div
            role="status"
            aria-label="Loading settings"
            className="flex items-center justify-center min-h-screen bg-surface"
        >
            <GradientSpinner size="md" />
        </div>
    );
}

function SettingsRetry({
    loaded,
    reload,
}: {
    loaded: boolean;
    reload: Source["loadSettings"];
}) {
    return (
        <div className="flex flex-col items-center justify-center gap-4 px-4 py-6">
            <p role="alert" className="text-red-400 text-sm text-center">
                {loaded
                    ? "Could not refresh your profile picture. Your edits are still here."
                    : "Could not load your settings. Try again before editing."}
            </p>
            <button
                type="button"
                onClick={() => void reload()}
                className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white text-sm rounded-full focus-visible:outline-2"
            >
                Retry
            </button>
        </div>
    );
}

function useSectionAnchor(loaded: boolean) {
    useEffect(() => {
        const hash = window.location.hash.slice(1);
        if (!hash || !loaded) return;
        const timer = window.setTimeout(() => {
            document
                .getElementById(hash)
                ?.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 100);
        return () => window.clearTimeout(timer);
    }, [loaded]);
}

function PreferenceSections({
    settings: userSettings,
    updateSettings: updateUserSettings,
    loadSettings,
}: Pick<Editor, "updateSettings" | "settings"> & Pick<Source, "loadSettings">) {
    const { sharedAccount } = useTidalStatus();
    return (
        <>
            {/* Account (includes Subsonic app password) */}
            <AccountSection
                settings={userSettings}
                onUpdate={updateUserSettings}
            />

            <SignInSecuritySection />

            {/* Social */}
            <SocialSection
                settings={userSettings}
                onUpdate={updateUserSettings}
                onReloadSettings={loadSettings}
            />

            {/* History & Personalization */}
            <PlaybackHistorySection />

            {/* Scrobbling */}
            <ScrobblingSection />

            {/* Playback */}
            <PlaybackSection
                value={userSettings.playbackQuality}
                onChange={(quality) =>
                    updateUserSettings({ playbackQuality: quality })
                }
                loudnessMode={userSettings.loudnessMode}
                onLoudnessModeChange={(mode) =>
                    updateUserSettings({ loudnessMode: mode })
                }
                tidalShared={sharedAccount === true}
            />

            {/* Integrations (YouTube Music, and TIDAL unless an admin shares it) */}
            <IntegrationsSection
                settings={userSettings}
                onUpdate={updateUserSettings}
            />

            {/* API Keys */}
            <APIKeysSection />
        </>
    );
}

function SaveSettings({
    isSaving,
    dirty,
    saveSettings,
    saveStatus,
}: Pick<Editor, "isSaving" | "dirty" | "saveSettings" | "saveStatus">) {
    return (
        <div className="sticky bottom-0 pt-8 pb-8">
            <div className="relative">
                <button
                    onClick={saveSettings}
                    disabled={isSaving || !dirty}
                    className="w-full bg-white text-black font-semibold py-3 px-4 rounded-full
                            hover:scale-[1.02] active:scale-[0.98] transition-transform
                            disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100"
                >
                    {isSaving ? "Saving..." : "Save"}
                </button>
                {/* Status appears below button, absolutely positioned */}
                <div className="absolute -bottom-6 left-1/2 -translate-x-1/2 bg-surface/90 backdrop-blur-sm px-3 py-0.5 rounded-full">
                    {saveStatus && <InlineStatus {...saveStatus} />}
                </div>
            </div>
        </div>
    );
}

function Preferences({
    source,
}: {
    source: Parameters<typeof useSettingsEditor>[0];
}) {
    const { loadError, loadSettings } = source;
    const editor = useSettingsEditor(source);
    const { settings, updateSettings } = editor;
    return (
        <SettingsLayout sidebarItems={sidebarItems} isAdmin={false}>
            {loadError && <SettingsRetry loaded reload={loadSettings} />}
            <PreferenceSections
                settings={settings}
                updateSettings={updateSettings}
                loadSettings={loadSettings}
            />
            <SaveSettings
                isSaving={editor.isSaving}
                saveSettings={editor.saveSettings}
                dirty={editor.dirty}
                saveStatus={editor.saveStatus}
            />
        </SettingsLayout>
    );
}

function ListenerSettings({ userId }: { userId: string }) {
    const source = useSettingsData(userId);
    const { saved, loadError, loadSettings } = source;
    useSectionAnchor(!!saved);
    if (saved) return <Preferences source={{ ...source, saved }} />;
    return loadError ? (
        <SettingsRetry loaded={false} reload={loadSettings} />
    ) : (
        <LoadingSettings />
    );
}

/** Mount a fresh editor and account controls for every signed-in listener. */
export default function SettingsPage() {
    const { user, isAuthenticated, isLoading } = useAuth();
    useSearchParams();
    if (isLoading) return <LoadingSettings />;
    if (!isAuthenticated || !user?.id) return null;
    return <ListenerSettings key={user.id} userId={user.id} />;
}
