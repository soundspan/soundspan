"use client";

import { useState } from "react";
import {
    DeviceAuthLinkPanel,
    SettingsSection,
    SettingsRow,
    SettingsToggle,
    SettingsSelect,
    SettingsInput,
    IntegrationCard,
} from "../ui";
import { UserSettings, SystemSettings } from "../../types";
import {
    useProviderStatus,
    useRefreshProviderStatus,
} from "@/hooks/useProviderStatus";
import { isRemoteProviderConnected } from "@/lib/providerStatus";
import { useListenerProviderLink } from "../../hooks/useListenerProviderLink";
import { SavePlaysRow } from "./SavePlaysRow";
// lucide-react 1.x removed brand icons (Youtube included); SquarePlay is the closest generic stand-in.
import {
    CheckCircle,
    XCircle,
    AlertTriangle,
    SquarePlay,
    ChevronDown,
    ChevronRight,
} from "lucide-react";

// ── Admin Section: enable/disable toggle (system-wide) ─────────────

interface YouTubeMusicAdminSectionProps {
    settings: SystemSettings;
    onUpdate: (updates: Partial<SystemSettings>) => void;
}

/**
 * Renders the YouTubeMusicAdminSection component.
 */
export function YouTubeMusicAdminSection({
    settings,
    onUpdate,
}: YouTubeMusicAdminSectionProps) {
    const [oauthExpanded, setOauthExpanded] = useState(
        !!(settings.ytMusicClientId || settings.ytMusicClientSecret),
    );

    return (
        <SettingsSection
            id="youtube-music-admin"
            title="YouTube Music"
            description="Enable or disable YouTube Music integration for all users"
        >
            <div className="mx-4 mt-3 mb-1 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <p className="text-xs text-amber-200/80">
                    This integration uses unofficial libraries and is not
                    affiliated with or endorsed by Google or YouTube. A YouTube
                    Music Premium subscription is required. Users are
                    responsible for ensuring their use complies with
                    YouTube&apos;s Terms of Service.
                </p>
            </div>
            <SettingsRow
                label="Enable YouTube Music"
                description="Enable YouTube Music search, browse, and streaming for all users"
            >
                <SettingsToggle
                    checked={settings.ytMusicEnabled}
                    onChange={(v) => onUpdate({ ytMusicEnabled: v })}
                />
            </SettingsRow>

            {settings.ytMusicEnabled && (
                <SavePlaysRow
                    id="youtube-save-plays"
                    checked={settings.saveYoutubePlays}
                    onChange={(checked) =>
                        onUpdate({ saveYoutubePlays: checked })
                    }
                    description="When anyone finishes a YouTube Music song, download it to everyone's library. Videos that are not on a YouTube Music album are skipped, and existing files are never replaced."
                />
            )}

            {settings.ytMusicEnabled && (
                <div className="mx-4 mb-2">
                    <button
                        onClick={() => setOauthExpanded(!oauthExpanded)}
                        className="flex items-center gap-2 text-sm text-gray-400 hover:text-gray-200 transition-colors py-2"
                    >
                        {oauthExpanded ? (
                            <ChevronDown className="w-4 h-4" />
                        ) : (
                            <ChevronRight className="w-4 h-4" />
                        )}
                        <span>Account Linking (Optional)</span>
                    </button>
                    <p className="text-xs text-gray-400 ml-6 mb-2">
                        Configure Google OAuth credentials to allow users to
                        link their personal YouTube Music accounts for library
                        access. Not required for search, browse, or streaming.
                    </p>
                    {oauthExpanded && (
                        <>
                            <SettingsRow
                                label="Client ID"
                                description={
                                    <>
                                        Google OAuth client ID (
                                        <a
                                            href="https://console.cloud.google.com/apis/credentials"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-blue-400 hover:underline"
                                        >
                                            create one here
                                        </a>{" "}
                                        — select &quot;TVs and Limited Input
                                        devices&quot;)
                                    </>
                                }
                            >
                                <SettingsInput
                                    value={settings.ytMusicClientId || ""}
                                    onChange={(v) =>
                                        onUpdate({ ytMusicClientId: v })
                                    }
                                    placeholder="Enter Client ID"
                                    className="w-64"
                                />
                            </SettingsRow>

                            <SettingsRow
                                label="Client Secret"
                                description="Corresponding client secret for the OAuth app"
                            >
                                <SettingsInput
                                    type="password"
                                    value={settings.ytMusicClientSecret || ""}
                                    onChange={(v) =>
                                        onUpdate({ ytMusicClientSecret: v })
                                    }
                                    placeholder="Enter Client Secret"
                                    className="w-64"
                                />
                            </SettingsRow>
                        </>
                    )}
                </div>
            )}
        </SettingsSection>
    );
}

// ── User Section: per-user OAuth + quality settings ────────────────

interface YouTubeMusicCardProps {
    settings: UserSettings;
    onUpdate: (updates: Partial<UserSettings>) => void;
}

/** Retire pending sign-in work when the active listener changes. */
export function YouTubeMusicCard(props: YouTubeMusicCardProps) {
    const connection = useProviderStatus("youtube");
    return (
        <ListenerCard
            key={connection.userId}
            {...props}
            connection={connection}
        />
    );
}

type Connection = ReturnType<typeof useProviderStatus>;
type Link = ReturnType<typeof useListenerProviderLink>;

function canLink({ status, available }: Connection) {
    return (
        available &&
        (status?.oauthConfigured ?? status?.credentialsConfigured) === true
    );
}

function cardState(connection: Connection, link: Link) {
    const { status, available, isStatusResolved } = connection;
    const connected = isRemoteProviderConnected(status, true);
    const configured = canLink(connection);
    const reason = !status
        ? "Could not check YouTube Music availability"
        : !status.enabled
          ? "Not enabled. Ask your administrator to enable it."
          : !status.available
            ? "YouTube Music service is not running"
            : undefined;
    return {
        connected,
        disabled: isStatusResolved && !!reason,
        disabledReason: reason,
        statusText: !isStatusResolved
            ? "Checking..."
            : connected
              ? "Connected"
              : available
                ? "Active"
                : "Not connected",
        statusColor: !isStatusResolved ? "gray" : available ? "green" : "red",
        isLoading:
            !isStatusResolved || link.busy || link.flow.phase === "loading",
        onConnect:
            configured && link.flow.phase !== "polling"
                ? link.start
                : undefined,
        onDisconnect: link.disconnect,
    } as const;
}

function WarningBanner() {
    return (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <p className="text-xs text-amber-200/80">
                Not affiliated with or endorsed by Google. Requires a YouTube
                Music Premium subscription. You are responsible for complying
                with YouTube&apos;s Terms of Service.
            </p>
        </div>
    );
}

function GoogleDevicePanel({ link }: { link: Link }) {
    const { session, phase } = link.flow;
    const userCode = session?.userCode;
    if (!userCode || phase !== "polling") {
        if (link.error || phase === "loading") return null;
        return (
            <p className="text-sm text-gray-400">
                Link your Google account for personal library access (optional).
            </p>
        );
    }
    return (
        <DeviceAuthLinkPanel
            userCode={userCode}
            verificationUrl={session.verificationUri}
            timeLeftSeconds={link.flow.timeLeftSeconds}
            copied={link.copy.copied}
            onCopyCode={() => void link.copy.copy(userCode)}
            onCancel={link.cancel}
            introText="Open the Google sign-in page if it didn't open automatically."
            pasteInstruction="Paste this code on the Google page"
            signInInstruction={
                <>
                    Sign in with your Google account and click{" "}
                    <strong className="text-white">Allow</strong>
                </>
            }
            openLinkLabel="Open Google Sign-In Page"
        />
    );
}

const qualityOptions = [
    { value: "LOW", label: "Low (64 kbps)" },
    { value: "MEDIUM", label: "Medium (128 kbps)" },
    { value: "HIGH", label: "High (256 kbps)" },
    { value: "LOSSLESS", label: "Lossless (best available)" },
];

function Preferences({
    settings,
    onUpdate,
    connected,
}: YouTubeMusicCardProps & { connected: boolean }) {
    return (
        <>
            <SettingsRow
                label="Show on Explore Page"
                description="Display YouTube Music shelves, charts, and moods on the Explore page"
            >
                <SettingsToggle
                    checked={settings.showYtMusicExplore}
                    onChange={(value) =>
                        onUpdate({ showYtMusicExplore: value })
                    }
                />
            </SettingsRow>
            {connected && (
                <SettingsRow
                    label="Streaming Quality"
                    description="Audio quality for YouTube Music streams"
                >
                    <SettingsSelect
                        value={settings.ytMusicQuality}
                        onChange={(value) =>
                            onUpdate({
                                ytMusicQuality:
                                    value as UserSettings["ytMusicQuality"],
                            })
                        }
                        options={qualityOptions}
                    />
                </SettingsRow>
            )}
        </>
    );
}

function ListenerCard({
    connection,
    ...props
}: YouTubeMusicCardProps & { connection: Connection }) {
    const refresh = useRefreshProviderStatus("youtube");
    const linked = isRemoteProviderConnected(connection.status, true);
    const link = useListenerProviderLink(
        "youtube",
        refresh,
        connection.isStatusResolved && (linked || !canLink(connection)),
    );
    const state = cardState(connection, link);
    return (
        <IntegrationCard
            icon={<SquarePlay className="w-5 h-5 text-red-500" />}
            title="YouTube Music"
            {...state}
            expanded
            warning={<WarningBanner />}
        >
            {!state.connected && canLink(connection) && (
                <GoogleDevicePanel link={link} />
            )}
            {link.error && (
                <div
                    role="alert"
                    className="flex items-start gap-2 text-sm text-red-400"
                >
                    <XCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    <span>{link.error}</span>
                </div>
            )}
            {state.connected && link.success && (
                <div
                    role="status"
                    className="flex items-center gap-2 text-sm text-green-400 mb-2"
                >
                    <CheckCircle className="w-4 h-4 flex-shrink-0" />
                    <span>{link.success}</span>
                </div>
            )}
            {connection.available && (
                <Preferences {...props} connected={state.connected} />
            )}
        </IntegrationCard>
    );
}
