"use client";

import { useEffect, useMemo } from "react";
import { useAuth } from "@/lib/auth-context";
import { useLatestRef } from "@/hooks/useLatestRef";
import { deviceLibrary } from "@/lib/deviceLibrary/runtime";
import { whileNoTransfer } from "@/lib/deviceLibrary/updateLock";
import { createPlaybackStorageKeys } from "@/lib/playbackStorage";
import { createFrontendLogger } from "@/lib/logger";
import { readMigratingStorageItem } from "@/lib/storage-migration";

type BrowserServiceWorkerRegistration = globalThis.ServiceWorkerRegistration;

const WAITING_WORKER_CHECK_INTERVAL_MS = 2000;
const ACTIVATION_TIMEOUT_MS = 10_000;
const REGISTRATION_RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000];
const SKIP_WAITING = { type: "SKIP_WAITING" };
const logger = createFrontendLogger("ServiceWorker");

function maybeActivateWaitingWorker(
    registration: BrowserServiceWorkerRegistration,
    context: string,
    deferredLogRef: { value: boolean },
    defer: boolean,
) {
    const waitingWorker = registration.waiting;
    if (!waitingWorker) {
        deferredLogRef.value = false;
        return;
    }

    const reportDeferral = () => {
        if (deferredLogRef.value) return;
        deferredLogRef.value = true;
        logger.info("Update deferred until playback and saves are idle", {
            context,
        });
    };
    if (defer) return reportDeferral();

    const activation = whileNoTransfer(() => activateWorker(waitingWorker));
    if (!activation) {
        deferredLogRef.value = false;
        waitingWorker.postMessage(SKIP_WAITING);
        return;
    }
    // The next check repeats an activation that failed.
    void activation.then(
        (isActivated) => {
            if (isActivated) deferredLogRef.value = false;
            else reportDeferral();
        },
        () => logger.warn("Service worker update could not be locked"),
    );
}

/** Resolves when the worker took over, so that no transfer starts before. */
function activateWorker(worker: ServiceWorker): Promise<void> {
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            worker.removeEventListener("statechange", onChange);
            resolve();
        };
        const onChange = () => {
            if (worker.state === "activated" || worker.state === "redundant") {
                finish();
            }
        };
        const timer = setTimeout(finish, ACTIVATION_TIMEOUT_MS);
        worker.addEventListener("statechange", onChange);
        worker.postMessage(SKIP_WAITING);
    });
}

function watchInstalling(
    registration: BrowserServiceWorkerRegistration,
    check: (context: string) => void,
) {
    let detach: (() => void) | undefined;
    const watch = () => {
        detach?.();
        const worker = registration.installing;
        if (!worker) return;
        const changed = () => {
            if (worker.state !== "installed" && worker.state !== "redundant")
                return;
            worker.removeEventListener("statechange", changed);
            if (
                worker.state === "installed" &&
                navigator.serviceWorker.controller
            )
                check("updatefound");
        };
        detach = () => worker.removeEventListener("statechange", changed);
        worker.addEventListener("statechange", changed);
    };
    registration.addEventListener("updatefound", watch);
    return () => {
        registration.removeEventListener("updatefound", watch);
        detach?.();
    };
}

function watchWaiting(
    registration: BrowserServiceWorkerRegistration,
    shouldDefer: () => boolean,
) {
    const deferred = { value: false };
    const check = (context: string) =>
        maybeActivateWaitingWorker(
            registration,
            context,
            deferred,
            shouldDefer(),
        );
    const onVisible = () => {
        if (!document.hidden) check("visibilitychange");
    };
    logger.info("Service worker registered", { scope: registration.scope });
    check("register");
    const stopWatching = watchInstalling(registration, check);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(
        () => check("poll"),
        WAITING_WORKER_CHECK_INTERVAL_MS,
    );
    return () => {
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", onVisible);
        stopWatching();
    };
}

/** Defer service worker activation during playback and saves to this device. */
export function ServiceWorkerRegistration() {
    const { user, isLoading } = useAuth();
    const key = useMemo(
        () => createPlaybackStorageKeys(user?.id).IS_PLAYING,
        [user?.id],
    );
    const playback = useLatestRef({ key, isLoading });
    useEffect(() => {
        if (typeof window === "undefined" || !("serviceWorker" in navigator))
            return;
        let disposed = false;
        let stop: (() => void) | undefined;
        const shouldDefer = () =>
            playback.current.isLoading ||
            deviceLibrary.isTransferring() ||
            readMigratingStorageItem(playback.current.key) === "true";
        const onChange = () => logger.info("Service worker controller updated");
        navigator.serviceWorker.addEventListener("controllerchange", onChange);
        let retry: ReturnType<typeof setTimeout> | undefined;
        const register = async (failures: number) => {
            try {
                const registration =
                    await navigator.serviceWorker.register("/sw.js");
                if (!disposed) stop = watchWaiting(registration, shouldDefer);
            } catch {
                if (disposed) return;
                logger.error("Service worker registration failed");
                // The last delay repeats for as long as the app stays open.
                const last = REGISTRATION_RETRY_DELAYS_MS.length - 1;
                retry = setTimeout(
                    () => void register(failures + 1),
                    REGISTRATION_RETRY_DELAYS_MS[Math.min(failures, last)],
                );
            }
        };
        void register(0);
        return () => {
            disposed = true;
            clearTimeout(retry);
            stop?.();
            navigator.serviceWorker.removeEventListener(
                "controllerchange",
                onChange,
            );
        };
    }, [playback]);

    return null;
}
