"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { api } from "@/lib/api";
import type { StreamingProvider } from "@/lib/providerStatus";
import { useProviderDeviceAuth } from "./useProviderDeviceAuth";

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
        show(null);
    }, []);
    useEffect(
        () => () => {
            generation.current++;
        },
        [],
    );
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

function useListenerPolling(
    provider: StreamingProvider,
    refresh: () => void,
    setSuccess: (message: string) => void,
    copy: ReturnType<typeof useCodeCopy>,
) {
    const username = useRef("");
    const tidal = provider === "tidal";
    return useProviderDeviceAuth(provider, {
        initiate: () =>
            tidal ? api.initiateTidalAuth() : api.initiateYtMusicAuth(),
        exchange: (code) =>
            tidal ? api.pollTidalAuth(code) : api.pollYtMusicAuth(code),
        onListenerLinked: refresh,
        confirm: (result) => {
            if (result.status !== "success") return false;
            username.current =
                ("username" in result &&
                    typeof result.username === "string" &&
                    result.username.trim()) ||
                "TIDAL user";
            return true;
        },
        onSessionStarted: (session) =>
            void copy.copy(session.userCode || "", session.verificationUri),
        onSessionFailed: copy.retire,
        onSuccess: () => {
            copy.retire();
            setSuccess(
                tidal
                    ? "Connected as " + username.current
                    : "YouTube Music account connected successfully!",
            );
        },
        expiredMessage: "The sign-in code has expired. Please try again.",
    });
}

function useDisconnect(
    provider: StreamingProvider,
    refresh: () => void,
    onSuccess: () => void,
    onFailure: () => void,
) {
    const [busy, setBusy] = useState(false);
    const pending = useRef(false);
    async function disconnect() {
        if (pending.current) return;
        pending.current = true;
        setBusy(true);
        const current = api.captureSession();
        try {
            const result =
                provider === "tidal"
                    ? await api.clearTidalStreamingAuth()
                    : await api.clearYtMusicAuth();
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

/** Keep link, copy and disconnect work scoped to the mounted listener and provider. */
export function useListenerProviderLink(
    provider: StreamingProvider,
    refresh: () => void,
    stopPending: boolean,
) {
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);
    const copy = useCodeCopy(setError);
    const flow = useListenerPolling(provider, refresh, setSuccess, copy);
    const { retire } = copy;
    const { cancel: stop, phase } = flow;
    useEffect(() => {
        if (stopPending && (phase === "loading" || phase === "polling")) {
            retire();
            stop();
        }
    }, [phase, retire, stop, stopPending]);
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
    const { busy, disconnect } = useDisconnect(provider, refresh, cancel, () =>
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
