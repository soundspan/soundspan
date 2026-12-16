"use client";

import { useRef } from "react";
import { api } from "@/lib/api";
import type { StreamingProvider } from "@/lib/providerStatus";
import {
    type DeviceAuthSession,
    type DeviceAuthPollOutcome,
    useDeviceAuthPolling,
} from "@/hooks/useDeviceAuthPolling";

function requireCode(value: unknown, preserve = false) {
    if (typeof value !== "string" || !value.trim()) throw new TypeError();
    return preserve ? value : value.trim();
}

function timerMs(seconds: number) {
    // Device grants use integer seconds. Browser timers take signed 32-bit milliseconds.
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 2_147_483)
        throw new TypeError();
    return seconds * 1_000;
}

function deviceLink(provider: StreamingProvider, value: string) {
    const address = requireCode(value, provider === "youtube");
    const tidal = provider === "tidal";
    const domain = tidal ? "tidal.com" : "google.com";
    if (!tidal && !/^https:\/\/[^\s\\]+$/i.test(address)) throw new TypeError();
    const url = new URL(
        tidal && !address.includes("://") ? "https://" + address : address,
    );
    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        (url.hostname !== domain && !url.hostname.endsWith("." + domain))
    )
        throw new TypeError();
    // Google requires the original provider URL and the exact case-sensitive code.
    return tidal ? url.href : address;
}

type Device = Awaited<
    ReturnType<typeof api.initiateTidalAuth | typeof api.initiateYtMusicAuth>
>;

function sessionFor(
    provider: StreamingProvider,
    data: Device,
    now: number,
): DeviceAuthSession {
    const google = provider === "youtube";
    const hasGoogleLink = "verification_url" in data;
    if (google !== hasGoogleLink) throw new TypeError();
    const address = hasGoogleLink
        ? data.verification_url
        : data.verification_uri_complete || data.verification_uri;
    return {
        deviceCode: requireCode(data.device_code, google),
        verificationUri: deviceLink(provider, address),
        userCode: requireCode(data.user_code, google),
        pollIntervalMs: timerMs(data.interval ?? 5),
        expiresAtMs:
            now + timerMs(google ? data.expires_in : (data.expires_in ?? 300)),
    };
}

interface Flow<Reply> {
    initiate: () => Promise<Device>;
    exchange: (code: string) => Promise<Reply>;
    onListenerLinked?: () => void;
    confirm: (reply: Reply) => boolean;
    onSessionStarted: (session: DeviceAuthSession) => void;
    onSessionFailed?: () => void;
    onSuccess: () => void;
    expiredMessage: string;
}

const failed = { status: "error", message: "Authentication failed" } as const;

/** Share validation and polling while keeping download and listener credentials separate. */
export function useProviderDeviceAuth<
    Reply extends { status?: string; slowDown?: boolean },
>(provider: StreamingProvider, flow: Flow<Reply>) {
    const startErrorMessage =
        provider === "tidal"
            ? "Failed to start TIDAL auth"
            : "Failed to start authentication. Check admin credentials.";
    const owner = useRef<() => boolean>(() => false);
    async function initiate() {
        const current = api.captureSession();
        owner.current = current;
        try {
            const device = await flow.initiate();
            if (!current()) throw new Error();
            return sessionFor(provider, device, Date.now());
        } catch {
            throw new Error(startErrorMessage);
        }
    }
    async function poll(code: string): Promise<DeviceAuthPollOutcome> {
        const current = owner.current;
        if (!current()) return failed;
        const result = await flow.exchange(code);
        if (!current() || !result) return failed;
        // An exchange can succeed on the server after the user starts over.
        // Only the initiating browser session can refresh its listener cache.
        if (result.status === "success") flow.onListenerLinked?.();
        if (owner.current !== current) return failed;
        if (result.status === "pending")
            return { status: "pending", slowDown: result.slowDown === true };
        if (result.status === "error" || !flow.confirm(result)) return failed;
        return { status: "success" };
    }
    return useDeviceAuthPolling({
        initiate,
        poll,
        onSessionStarted: flow.onSessionStarted,
        onSessionFailed: flow.onSessionFailed,
        onSuccess: flow.onSuccess,
        expiredMessage: flow.expiredMessage,
        startErrorMessage,
    });
}
