/**
 * Asks the service worker to keep the offline page while this device has
 * saved music. The worker owns the cached files.
 */
let lastRequest: boolean | null = null;

async function postToWorker(hasFiles: boolean): Promise<void> {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
        return;
    }
    const { active } = await navigator.serviceWorker.ready;
    active?.postMessage({
        type: hasFiles ? "KEEP_DEVICE_SHELL" : "DROP_DEVICE_SHELL",
    });
}

/** Keeps or drops the offline page. Repeats of the same answer do nothing. */
export function syncAppShell(hasFiles: boolean): void {
    if (lastRequest === hasFiles) return;
    lastRequest = hasFiles;
    void postToWorker(hasFiles);
}
