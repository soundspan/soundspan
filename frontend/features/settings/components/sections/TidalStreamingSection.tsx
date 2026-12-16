"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import {
    DeviceAuthLinkPanel,
    SettingsRow,
    SettingsSelect,
    SettingsToggle,
    IntegrationCard,
} from "../ui";
import { UserSettings } from "../../types";
import { CheckCircle, XCircle, AlertTriangle, Music2 } from "lucide-react";
import { api } from "@/lib/api";
import { useTidalStatus, useRefreshTidalStatus } from "@/hooks/useTidalStatus";
import { useDeviceAuthPolling } from "@/hooks/useDeviceAuthPolling";

interface TidalStreamingCardProps {
    settings: UserSettings;
    onUpdate: (updates: Partial<UserSettings>) => void;
}

const QUALITY_OPTIONS = [
    { value: "LOW", label: "Low (AAC 96 kbps)" },
    { value: "HIGH", label: "High (AAC 320 kbps)" },
    { value: "LOSSLESS", label: "Lossless (FLAC 16-bit / 44.1 kHz)" },
    {
        value: "HI_RES_LOSSLESS",
        label: "Max / Hi-Res (FLAC up to 24-bit / 192 kHz)",
    },
];

/** Keep the pending device flow and confirmation specific to the active listener. */
export function TidalStreamingCard(props: TidalStreamingCardProps) {
    const connection = useTidalStatus();
    return (
        <ListenerCard
            key={connection.userId}
            {...props}
            connection={connection}
        />
    );
}

function requireCode(value: unknown) {
    if (typeof value !== "string" || !value.trim()) throw new TypeError();
    return value.trim();
}

function timerMs(seconds: number) {
    // The device contract uses integer seconds. Browser timers take signed 32-bit milliseconds.
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 2_147_483)
        throw new TypeError();
    return seconds * 1_000;
}

async function initiateAuth() {
    try {
        const data = await api.initiateTidalAuth();
        const address = requireCode(
            data.verification_uri_complete || data.verification_uri,
        );
        // TIDAL can omit the scheme. Device authorization requires TLS (RFC 8628 §3.3).
        const url = new URL(
            address.includes("://") ? address : "https://" + address,
        );
        if (url.protocol !== "https:" || url.username || url.password)
            throw new TypeError();
        return {
            deviceCode: requireCode(data.device_code),
            verificationUri: url.href,
            userCode: requireCode(data.user_code),
            pollIntervalMs: timerMs(data.interval ?? 5),
            expiresAtMs: Date.now() + timerMs(data.expires_in ?? 300),
        };
    } catch {
        throw new Error("Failed to start TIDAL auth");
    }
}

function copyFromField(code: string) {
    const textarea = document.createElement("textarea");
    textarea.value = code;
    document.body.appendChild(textarea);
    try {
        textarea.select();
        return document.execCommand("copy");
    } catch {
        return false;
    } finally {
        textarea.remove();
    }
}

function useCodeCopy(setError: (message: string) => void) {
    const [feedback, show] = useState<{ delay: number } | null>(null);
    const generation = useRef(0);
    const retire = useCallback(() => {
        generation.current++;
    }, []);
    useEffect(() => retire, [retire]);
    useEffect(() => {
        if (!feedback) return;
        const timer = setTimeout(() => show(null), feedback.delay);
        return () => clearTimeout(timer);
    }, [feedback]);
    const copy = useCallback(
        async (code: string, url?: string) => {
            const attempt = ++generation.current;
            const current = api.captureSession();
            let copied = false;
            try {
                await navigator.clipboard.writeText(code);
                copied = true;
            } catch {
                // On an explicit copy, try the selected field fallback below.
            }
            if (!current() || generation.current !== attempt) return;
            if (copied || (!url && copyFromField(code)))
                show({ delay: url ? 3_000 : 2_000 });
            else if (!url) setError("Copy the code manually");
            if (url) window.open(url, "_blank", "noopener,noreferrer");
        },
        [setError],
    );
    return { copied: !!feedback, copy, retire };
}

function useTidalPolling(
    setSuccess: (message: string) => void,
    copy: ReturnType<typeof useCodeCopy>,
) {
    const refresh = useRefreshTidalStatus();
    const username = useRef("");
    const poll = async (deviceCode: string) => {
        const current = api.captureSession();
        const result = await api.pollTidalAuth(deviceCode);
        if (!current() || result?.status === "pending")
            return { status: "pending" } as const;
        if (result?.status !== "success") {
            return {
                status: "error",
                message: "Authentication failed",
            } as const;
        }
        // The server can finish linking after the Settings view closes.
        refresh();
        username.current =
            (typeof result.username === "string" && result.username.trim()) ||
            "TIDAL user";
        return { status: "success" } as const;
    };
    return useDeviceAuthPolling({
        initiate: initiateAuth,
        poll,
        onSessionStarted: (session) =>
            void copy.copy(session.userCode || "", session.verificationUri),
        onSuccess: () => {
            copy.retire();
            setSuccess("Connected as " + username.current);
        },
        expiredMessage: "The sign-in code has expired. Please try again.",
        startErrorMessage: "Failed to start TIDAL auth",
    });
}

function useDisconnect(onSuccess: () => void, onFailure: () => void) {
    const [busy, setBusy] = useState(false);
    const pending = useRef(false);
    const refresh = useRefreshTidalStatus();
    async function disconnect() {
        if (pending.current) return;
        pending.current = true;
        setBusy(true);
        const current = api.captureSession();
        try {
            const result = await api.clearTidalStreamingAuth();
            if (!current()) return;
            if (result?.success !== true) return onFailure();
            refresh();
            onSuccess();
        } catch {
            if (current()) onFailure();
        } finally {
            pending.current = false;
            setBusy(false);
        }
    }
    return { busy, disconnect };
}

function useTidalLink() {
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const copy = useCodeCopy(setError);
    const flow = useTidalPolling(setSuccess, copy);
    const cancel = () => {
        copy.retire();
        flow.cancel();
        setError(null);
        setSuccess(null);
    };
    const start = () => {
        cancel();
        void flow.start();
    };
    const { busy, disconnect } = useDisconnect(cancel, () =>
        setError("Failed to disconnect"),
    );
    return {
        error: flow.error || error,
        success,
        flow,
        start,
        cancel,
        disconnect,
        busy,
        copy,
    };
}

type Connection = ReturnType<typeof useTidalStatus>;
type Link = ReturnType<typeof useTidalLink>;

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
                    options={QUALITY_OPTIONS}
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
    const link = useTidalLink();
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
