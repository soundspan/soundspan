"use client";

import { useState, useRef } from "react";
import {
    SettingsRow,
    SettingsInput,
    SettingsSelect,
    SettingsToggle,
    InfoTooltip,
    IntegrationCard,
} from "../ui";
import { SystemSettings } from "../../types";
import {
    ExternalLink,
    CheckCircle,
    XCircle,
    Loader2,
    AlertTriangle,
    Music2,
} from "lucide-react";
import { InlineStatus } from "@/components/ui/InlineStatus";
import { useRefreshTidalStatus } from "@/hooks/useTidalStatus";
import { api } from "@/lib/api";
import { useProviderDeviceAuth } from "../../hooks/useProviderDeviceAuth";
import { tidalQualityOptions } from "./tidalQuality";
import { useConnectionTest } from "@/features/settings/hooks/useConnectionTest";
import { useRequestsFeature } from "@/hooks/useMusicRequests";
import { SavePlaysRow } from "./SavePlaysRow";

interface TidalCardProps {
    settings: SystemSettings;
    onUpdate: (updates: Partial<SystemSettings>) => void;
    onTest: (
        service: string,
    ) => Promise<{ success: boolean; version?: string; error?: string }>;
    isTesting: boolean;
}

type PreferencesProps = Pick<TidalCardProps, "settings" | "onUpdate">;
type AdminResult = Awaited<ReturnType<typeof api.tidalPollAuth>>;

function adminConnection(result: AdminResult) {
    if (
        result.success !== true ||
        result.status !== undefined ||
        typeof result.user_id !== "string" ||
        !result.user_id.trim() ||
        typeof result.country_code !== "string" ||
        !result.country_code.trim()
    )
        return null;
    const name =
        (typeof result.username === "string" && result.username.trim()) ||
        result.user_id;
    return { userId: result.user_id, countryCode: result.country_code, name };
}

function useDownloadAuth({ settings, onUpdate }: PreferencesProps) {
    const refreshTidalStatus = useRefreshTidalStatus();
    const [message, setMessage] = useState("");
    const confirmed = useRef<ReturnType<typeof adminConnection>>(null);
    const flow = useProviderDeviceAuth("tidal", {
        initiate: () => api.tidalDeviceAuth(),
        exchange: (code) => api.tidalPollAuth(code),
        confirm: (result) => {
            confirmed.current = adminConnection(result);
            return !!confirmed.current;
        },
        onSessionStarted: ({ verificationUri }) => {
            window.open(verificationUri, "_blank", "noopener,noreferrer");
        },
        onSuccess: () => {
            const account = confirmed.current;
            if (!account) return;
            setMessage("Authenticated as " + account.name);
            onUpdate({
                tidalEnabled: true,
                tidalConnected: true,
                tidalUserId: account.userId,
                tidalCountryCode: account.countryCode,
            });
            // The server already uses the new account. Drop the old one's pages.
            if (settings.tidalStreamingUseInstanceAccount) refreshTidalStatus();
        },
        expiredMessage: "Device code expired. Please try again.",
    });
    return { flow, message };
}

type AdminAuth = ReturnType<typeof useDownloadAuth>;

function AuthButton({
    flow,
    isAuthenticated,
}: {
    flow: AdminAuth["flow"];
    isAuthenticated: boolean;
}) {
    const { phase: authState } = flow;
    return (
        <button
            type="button"
            onClick={() => void flow.start()}
            disabled={authState === "loading" || authState === "polling"}
            className="px-4 py-1.5 text-sm bg-white text-black font-medium rounded-full
                                hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
        >
            {authState === "loading" && (
                <span className="inline-flex items-center gap-2">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Starting...
                </span>
            )}
            {authState === "polling" && (
                <span className="inline-flex items-center gap-2">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Waiting for approval...
                </span>
            )}
            {authState !== "loading" &&
                authState !== "polling" &&
                (isAuthenticated
                    ? "Re-authenticate"
                    : "Authenticate with TIDAL")}
        </button>
    );
}

function AuthMessage({ flow, message: authMessage }: AdminAuth) {
    const { phase: authState, error: authError } = flow;
    const authUrl = flow.session?.verificationUri;
    return (
        <>
            {authState === "polling" && authUrl && (
                <p className="text-xs text-white/60">
                    If the browser didn&apos;t open, visit:{" "}
                    <a
                        href={authUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-brand hover:underline break-all"
                    >
                        {authUrl}
                    </a>
                </p>
            )}

            {authState === "success" && (
                <p
                    role="status"
                    className="text-xs text-green-400 flex items-center gap-1"
                >
                    <CheckCircle className="w-3 h-3" /> {authMessage}
                </p>
            )}

            {authState === "error" && (
                <p
                    role="alert"
                    className="text-xs text-red-400 flex items-center gap-1"
                >
                    <XCircle className="w-3 h-3" /> {authError}
                </p>
            )}
        </>
    );
}

function DownloadAccount({ settings, onUpdate }: PreferencesProps) {
    const isAuthenticated = settings.tidalEnabled && settings.tidalConnected;
    const auth = useDownloadAuth({ settings, onUpdate });
    return (
        <SettingsRow
            label="TIDAL Account"
            description={
                isAuthenticated ? (
                    <span className="flex items-center gap-1.5 text-green-400">
                        <CheckCircle className="w-3 h-3" />
                        Logged in (User: {settings.tidalUserId})
                    </span>
                ) : (
                    <span className="flex items-center gap-1.5">
                        Authenticate with your TIDAL account via device code
                        <a
                            href="https://tidal.com"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-brand hover:underline"
                        >
                            <ExternalLink className="w-3 h-3" />
                            TIDAL
                        </a>
                    </span>
                )
            }
        >
            <div className="flex flex-col gap-2">
                <AuthButton
                    flow={auth.flow}
                    isAuthenticated={isAuthenticated}
                />
                <AuthMessage {...auth} />
            </div>
        </SettingsRow>
    );
}

const sharingHelp =
    "Everyone searches, browses and streams TIDAL as this account. All users see its mixes and recommendations, and what they play may change its TIDAL history and recommendations. Many streams at once may fail or put the account at risk. You are responsible for following TIDAL's terms.";

function ShareAccount({
    settings,
    onUpdate,
    isAuthenticated,
}: PreferencesProps & { isAuthenticated: boolean }) {
    const shared = settings.tidalStreamingUseInstanceAccount === true;
    return (
        <SettingsRow
            label="Share TIDAL streaming with all users"
            labelExtra={<InfoTooltip text={sharingHelp} />}
            htmlFor="tidal-share-streaming"
            description={
                isAuthenticated || shared
                    ? "Users stream through this account. Their own TIDAL settings are hidden, and their TIDAL links are paused."
                    : "Connect the TIDAL account first."
            }
        >
            <SettingsToggle
                id="tidal-share-streaming"
                checked={shared}
                disabled={!isAuthenticated && !shared}
                onChange={(checked) =>
                    onUpdate({ tidalStreamingUseInstanceAccount: checked })
                }
            />
        </SettingsRow>
    );
}

const namingHelp = (
    <div className="space-y-2">
        <span>
            How downloaded files are organized. Use{" "}
            <code className="text-xs text-white/60">/</code> to create folders.
        </span>
        <details className="text-xs">
            <summary className="cursor-pointer text-brand hover:underline select-none">
                Show available variables
            </summary>
            <div className="mt-2 space-y-2 text-white/60">
                <div>
                    <p className="text-white/80 font-medium mb-1">
                        Track / Item
                    </p>
                    <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                        <code>{"{item.number}"}</code>
                        <span>
                            Track number (use <code>{":02d"}</code> for
                            zero-padded)
                        </span>
                        <code>{"{item.volume}"}</code>
                        <span>Disc / volume number</span>
                        <code>{"{item.title}"}</code>
                        <span>Track title</span>
                        <code>{"{item.title_version}"}</code>
                        <span>
                            Title + version, e.g. &quot;One More Time (Radio
                            Edit)&quot;
                        </span>
                        <code>{"{item.artist}"}</code>
                        <span>Primary artist</span>
                        <code>{"{item.artists}"}</code>
                        <span>All main artists</span>
                        <code>{"{item.features}"}</code>
                        <span>Featured artists</span>
                        <code>{"{item.version}"}</code>
                        <span>
                            Version string (e.g. &quot;Remastered&quot;)
                        </span>
                        <code>{"{item.quality}"}</code>
                        <span>Audio quality</span>
                        <code>{"{item.isrc}"}</code>
                        <span>ISRC code</span>
                        <code>{"{item.bpm}"}</code>
                        <span>BPM (if available)</span>
                        <code>{"{item.explicit}"}</code>
                        <span>&quot;E&quot; if explicit</span>
                    </div>
                </div>
                <div>
                    <p className="text-white/80 font-medium mb-1">Album</p>
                    <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                        <code>{"{album.artist}"}</code>
                        <span>Album artist</span>
                        <code>{"{album.artists}"}</code>
                        <span>All album artists</span>
                        <code>{"{album.title}"}</code>
                        <span>Album title</span>
                        <code>{"{album.date:%Y}"}</code>
                        <span>Release year (date is formattable)</span>
                        <code>{"{album.release}"}</code>
                        <span>Type: ALBUM, EP, or SINGLE</span>
                        <code>{"{album.explicit}"}</code>
                        <span>&quot;E&quot; if explicit</span>
                    </div>
                </div>
                <div>
                    <p className="text-white/80 font-medium mb-1">Examples</p>
                    <div className="space-y-1">
                        <div>
                            <code className="text-white/50">
                                {
                                    "{album.artist}/{album.title}/{item.volume}-{item.number:02d} {item.title}"
                                }
                            </code>
                        </div>
                        <div className="pl-3 text-white/40">
                            → Pink Floyd/The Wall/1-04 The Happiest Days of Our
                            Lives
                        </div>
                        <div>
                            <code className="text-white/50">
                                {
                                    "{album.artist}/{album.title} ({album.date:%Y})/{item.number:02d}. {item.title}"
                                }
                            </code>
                        </div>
                        <div className="pl-3 text-white/40">
                            → Pink Floyd/The Dark Side of the Moon (1973)/04.
                            Time
                        </div>
                        <div>
                            <code className="text-white/50">
                                {"{item.artist} - {item.title}"}
                            </code>
                        </div>
                        <div className="pl-3 text-white/40">
                            → Pink Floyd - Time (flat, no folders)
                        </div>
                    </div>
                </div>
            </div>
        </details>
    </div>
);

function DownloadPreferences({ settings, onUpdate }: PreferencesProps) {
    return (
        <>
            <SettingsRow
                label="Download Quality"
                htmlFor="tidal-download-quality"
                description="Audio quality for TIDAL downloads (requires matching TIDAL subscription)"
            >
                <SettingsSelect
                    id="tidal-download-quality"
                    value={settings.tidalQuality || "HIGH"}
                    onChange={(v) =>
                        onUpdate({
                            tidalQuality: v as SystemSettings["tidalQuality"],
                        })
                    }
                    options={tidalQualityOptions}
                />
            </SettingsRow>

            {/* Country code */}
            <SettingsRow
                label="Country Code"
                htmlFor="tidal-download-country"
                description="Your TIDAL account region (auto-detected on login)"
            >
                <SettingsInput
                    id="tidal-download-country"
                    value={settings.tidalCountryCode || "US"}
                    onChange={(v) => onUpdate({ tidalCountryCode: v })}
                    placeholder="US"
                    className="w-24"
                />
            </SettingsRow>
            <SettingsRow
                label="File Naming Template"
                htmlFor="tidal-file-template"
                description={namingHelp}
            >
                <SettingsInput
                    id="tidal-file-template"
                    value={
                        settings.tidalFileTemplate ||
                        "{album.artist}/{album.title}/{item.number:02d}. {item.title}"
                    }
                    onChange={(v) => onUpdate({ tidalFileTemplate: v })}
                    placeholder="{album.artist}/{album.title}/{item.number:02d}. {item.title}"
                    className="w-full max-w-md font-mono text-xs"
                />
            </SettingsRow>
        </>
    );
}

const LOSSLESS_QUALITIES: ReadonlyArray<SystemSettings["tidalQuality"]> = [
    "LOSSLESS",
    "HI_RES_LOSSLESS",
];

/** Save finished TIDAL songs, and optionally upgrade YouTube downloads. */
function SavePlaysPreferences({ settings, onUpdate }: PreferencesProps) {
    const requests = useRequestsFeature();
    const isLossless = LOSSLESS_QUALITIES.includes(settings.tidalQuality);
    return (
        <>
            <SavePlaysRow
                id="tidal-save-plays"
                checked={settings.saveTidalPlays}
                onChange={(checked) => onUpdate({ saveTidalPlays: checked })}
                description="When anyone finishes a TIDAL song, download it to everyone's library with this account. Songs the library already has are skipped."
            />
            {settings.saveTidalPlays && !requests.off && (
                <SettingsRow
                    label="Upgrade songs from YouTube"
                    htmlFor="tidal-upgrade-youtube"
                    description={
                        isLossless
                            ? "Replace a song that was downloaded from YouTube when TIDAL has a lossless copy. The YouTube file moves to a hidden folder. No other file is ever replaced."
                            : "Needs a lossless Download Quality. Replaces only songs that were downloaded from YouTube."
                    }
                >
                    <SettingsToggle
                        id="tidal-upgrade-youtube"
                        checked={settings.upgradeYoutubeSongs}
                        onChange={(checked) =>
                            onUpdate({ upgradeYoutubeSongs: checked })
                        }
                    />
                </SettingsRow>
            )}
        </>
    );
}

function TestConnection({
    isTesting,
    isAuthenticated,
    onTest,
}: Pick<TidalCardProps, "isTesting" | "onTest"> & {
    isAuthenticated: boolean;
}) {
    const {
        status: testStatus,
        message: testMessage,
        runTest,
        reset,
    } = useConnectionTest({
        loadingMessage: "Checking TIDAL...",
        successMessage: "Connected to TIDAL",
    });
    const handleTest = () => runTest(() => onTest("tidal"));
    return (
        <div className="pt-2 space-y-2">
            <div className="inline-flex items-center gap-3">
                <button
                    type="button"
                    onClick={handleTest}
                    disabled={isTesting || !isAuthenticated}
                    className="px-4 py-1.5 text-sm bg-white text-black font-medium rounded-full
                                hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                >
                    {testStatus === "loading"
                        ? "Testing..."
                        : "Test Connection"}
                </button>
                <InlineStatus
                    status={testStatus}
                    message={testMessage}
                    onClear={reset}
                />
            </div>
            <p className="text-xs text-white/40">
                Downloads will be saved using your file naming template
            </p>
        </div>
    );
}

const warningBanner = (
    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <p className="text-xs text-amber-200/80">
            Not affiliated with or endorsed by TIDAL. Intended for personal use
            with your own subscription. You are responsible for complying with
            TIDAL&apos;s Terms of Service and applicable copyright laws.
        </p>
    </div>
);

/** Manage the administrator's download account separately from listener streaming. */
export function TidalCard({
    settings,
    onUpdate,
    onTest,
    isTesting,
}: TidalCardProps) {
    const isAuthenticated = !!(
        settings.tidalConnected && settings.tidalEnabled
    );

    const statusText = settings.tidalEnabled
        ? isAuthenticated
            ? `Enabled (User: ${settings.tidalUserId})`
            : "Enabled — not authenticated"
        : "Disabled";

    const statusColor: "green" | "gray" =
        settings.tidalEnabled && isAuthenticated ? "green" : "gray";

    return (
        <IntegrationCard
            icon={<Music2 className="w-5 h-5 text-cyan-400" />}
            title="TIDAL"
            statusText={statusText}
            statusColor={statusColor}
            connected={false}
            expanded={settings.tidalEnabled}
            warning={warningBanner}
            headerAction={
                <SettingsToggle
                    id="tidal-enabled"
                    checked={settings.tidalEnabled}
                    onChange={(checked) => onUpdate({ tidalEnabled: checked })}
                />
            }
        >
            {settings.tidalEnabled && (
                <div className="space-y-1">
                    <DownloadAccount settings={settings} onUpdate={onUpdate} />
                    <ShareAccount
                        settings={settings}
                        isAuthenticated={isAuthenticated}
                        onUpdate={onUpdate}
                    />
                    <DownloadPreferences
                        settings={settings}
                        onUpdate={onUpdate}
                    />
                    <SavePlaysPreferences
                        settings={settings}
                        onUpdate={onUpdate}
                    />
                    <TestConnection
                        isAuthenticated={isAuthenticated}
                        onTest={onTest}
                        isTesting={isTesting}
                    />
                </div>
            )}
        </IntegrationCard>
    );
}
