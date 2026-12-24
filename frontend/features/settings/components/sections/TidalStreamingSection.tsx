"use client";

import { useState } from "react";
import {
    DeviceAuthLinkPanel,
    SettingsRow,
    SettingsSelect,
    SettingsToggle,
    IntegrationCard,
} from "../ui";
import { UserSettings } from "../../types";
import { CheckCircle, XCircle, AlertTriangle, Music2 } from "lucide-react";
import { tidalQualityOptions } from "./tidalQuality";
import { useTidalStatus, useRefreshTidalStatus } from "@/hooks/useTidalStatus";
import { useListenerProviderLink } from "../../hooks/useListenerProviderLink";

interface TidalStreamingCardProps {
    settings: UserSettings;
    onUpdate: (updates: Partial<UserSettings>) => void;
}

/**
 * Keep the pending device flow and confirmation specific to the active listener.
 * Render nothing while an admin shares the TIDAL account.
 */
export function TidalStreamingCard(props: TidalStreamingCardProps) {
    const connection = useTidalStatus();
    const { sharedAccount } = connection;
    // Wait for the first answer, then keep the last confirmed mode. A sign-in
    // clears the status, and a failed recheck does not change the mode.
    const [shared, setShared] = useState<boolean>();
    const failed = sharedAccount === null;
    const mode = sharedAccount ?? shared ?? (failed ? false : undefined);
    if (mode !== shared) setShared(mode);
    if (mode !== false) return null;
    return (
        <ListenerCard
            key={connection.userId}
            {...props}
            connection={connection}
        />
    );
}

type Connection = ReturnType<typeof useTidalStatus>;
type Link = ReturnType<typeof useListenerProviderLink>;

function cardState(connection: Connection, link: Link) {
    const { status, available, isStatusResolved } = connection;
    const loading = !isStatusResolved;
    const reason = !status
        ? "Could not check TIDAL availability"
        : !status.enabled
          ? "Not enabled. Ask your administrator to enable it."
          : !status.available
            ? "TIDAL service is not running"
            : undefined;
    return {
        disabled: !loading && !!reason,
        disabledReason: reason,
        statusText: loading
            ? "Checking..."
            : available
              ? "Connected"
              : "Not connected",
        statusColor: loading ? "gray" : available ? "green" : "red",
        expanded:
            available ||
            !!link.error ||
            link.flow.phase === "polling" ||
            link.flow.phase === "loading",
        isLoading: loading || link.busy || link.flow.phase === "loading",
    } as const;
}
function WarningBanner() {
    return (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <p className="text-xs text-amber-200/80">
                Not affiliated with or endorsed by TIDAL. Requires an active
                TIDAL subscription. You are responsible for complying with
                TIDAL&apos;s Terms of Service.
            </p>
        </div>
    );
}

function DevicePanel({ link }: { link: Link }) {
    const { session, phase } = link.flow;
    const userCode = session?.userCode;
    if (!userCode || phase !== "polling") return null;
    return (
        <div className="space-y-3">
            <DeviceAuthLinkPanel
                userCode={userCode}
                verificationUrl={session.verificationUri}
                timeLeftSeconds={link.flow.timeLeftSeconds}
                copied={link.copy.copied}
                onCopyCode={() => void link.copy.copy(userCode)}
                onCancel={link.cancel}
                introText="A TIDAL authorization page should have opened. If it didn't, click the link below."
                pasteInstruction="Enter this code on the TIDAL page"
                signInInstruction={
                    <>
                        Sign in with your TIDAL account and click{" "}
                        <strong className="text-white">Allow</strong>
                    </>
                }
                openLinkLabel="Open TIDAL Authorization Page"
            />
        </div>
    );
}

function Preferences({ settings, onUpdate }: TidalStreamingCardProps) {
    return (
        <>
            <SettingsRow
                label="Show on Explore Page"
                description="Display TIDAL mixes, moods, and shelves on the Explore page"
            >
                <SettingsToggle
                    checked={settings.showTidalExplore}
                    onChange={(v) => onUpdate({ showTidalExplore: v })}
                />
            </SettingsRow>
            <SettingsRow
                label="Streaming Quality"
                description="Audio quality for TIDAL streaming (requires matching subscription)"
            >
                <SettingsSelect
                    value={settings.tidalStreamingQuality || "HIGH"}
                    onChange={(v) =>
                        onUpdate({
                            tidalStreamingQuality:
                                v as UserSettings["tidalStreamingQuality"],
                        })
                    }
                    options={tidalQualityOptions}
                />
            </SettingsRow>
        </>
    );
}

function ListenerCard({
    settings,
    onUpdate,
    connection,
}: TidalStreamingCardProps & { connection: Connection }) {
    const refresh = useRefreshTidalStatus();
    const link = useListenerProviderLink(
        "tidal",
        refresh,
        connection.isStatusResolved &&
            (connection.available ||
                !connection.status?.enabled ||
                !connection.status.available),
    );
    return (
        <IntegrationCard
            icon={<Music2 className="w-5 h-5 text-cyan-400" />}
            title="TIDAL"
            {...cardState(connection, link)}
            connected={connection.available}
            onConnect={link.start}
            onDisconnect={link.disconnect}
            warning={<WarningBanner />}
        >
            {!connection.available && connection.status?.available && (
                <DevicePanel link={link} />
            )}
            {link.error && (
                <div
                    role="alert"
                    className="flex items-center gap-2 text-sm text-red-400"
                >
                    <XCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    <span>{link.error}</span>
                </div>
            )}
            {connection.available && link.success && (
                <div className="flex items-center gap-2 text-sm text-green-400 mb-2">
                    <CheckCircle className="w-4 h-4 flex-shrink-0" />
                    <span>{link.success}</span>
                </div>
            )}
            {connection.available && (
                <Preferences settings={settings} onUpdate={onUpdate} />
            )}
        </IntegrationCard>
    );
}
