"use client";

import { useRef } from "react";
import { api } from "@/lib/api";
import {
    type DeviceAuthSession,
    type DeviceAuthPollOutcome,
    useDeviceAuthPolling,
} from "@/hooks/useDeviceAuthPolling";

function requireCode(value: unknown) {
    if (typeof value !== "string" || !value.trim()) throw new TypeError();
    return value.trim();
}

function timerMs(seconds: number) {
    // Device grants use integer seconds. Browser timers take signed 32-bit milliseconds.
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 2_147_483)
        throw new TypeError();
    return seconds * 1_000;
}

function deviceLink(value: string) {
    const address = requireCode(value);
    const url = new URL(
        address.includes("://") ? address : "https://" + address,
    );
    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        (url.hostname !== "tidal.com" && !url.hostname.endsWith(".tidal.com"))
    )
        throw new TypeError();
    return url.href;
}

type Device = Awaited<ReturnType<typeof api.initiateTidalAuth>>;

function sessionFor(data: Device, now: number): DeviceAuthSession {
    return {
        deviceCode: requireCode(data.device_code),
        verificationUri: deviceLink(
            data.verification_uri_complete || data.verification_uri,
        ),
        userCode: requireCode(data.user_code),
        pollIntervalMs: timerMs(data.interval ?? 5),
        expiresAtMs: now + timerMs(data.expires_in ?? 300),
    };
}

interface Flow<Reply> {
    initiate: () => Promise<Device>;
    exchange: (code: string) => Promise<Reply>;
    confirm: (reply: Reply) => boolean;
    onSessionStarted: (session: DeviceAuthSession) => void;
    onSessionFailed?: () => void;
    onSuccess: () => void;
    expiredMessage: string;
}

const failed = { status: "error", message: "Authentication failed" } as const;

/** Share validation and polling while keeping download and listener credentials separate. */
export function useTidalDeviceAuth<
    Reply extends { status?: string; slowDown?: boolean },
>(flow: Flow<Reply>) {
    const owner = useRef<() => boolean>(() => false);
    async function initiate() {
        const current = api.captureSession();
        owner.current = current;
        try {
            const device = await flow.initiate();
            if (!current()) throw new Error();
            return sessionFor(device, Date.now());
        } catch {
            throw new Error("Failed to start TIDAL auth");
        }
    }
    async function poll(code: string): Promise<DeviceAuthPollOutcome> {
        const current = owner.current;
        if (!current()) return failed;
        const result = await flow.exchange(code);
        if (!current() || owner.current !== current || !result) return failed;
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
        startErrorMessage: "Failed to start TIDAL auth",
    });
}
