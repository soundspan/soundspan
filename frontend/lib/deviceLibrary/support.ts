/** Why this browser cannot save music. */
export type UnsupportedReason =
    "insecure" | "noStorage" | "noServiceWorker" | "noVerification";

interface BrowserCapabilities {
    isSecureContext: boolean;
    hasIndexedDb: boolean;
    hasServiceWorker: boolean;
    hasDigest: boolean;
}

/** Returns the first missing requirement, or null when all are met. */
export function findUnsupportedReason(
    capabilities: BrowserCapabilities,
): UnsupportedReason | null {
    // Browsers hide the other features on plain HTTP, so report HTTP first.
    if (!capabilities.isSecureContext) return "insecure";
    if (!capabilities.hasIndexedDb) return "noStorage";
    if (!capabilities.hasServiceWorker) return "noServiceWorker";
    if (!capabilities.hasDigest) return "noVerification";
    return null;
}

/** Reads the capabilities of the running browser. */
export function readBrowserCapabilities(): BrowserCapabilities {
    return {
        isSecureContext: globalThis.isSecureContext === true,
        hasIndexedDb: typeof indexedDB !== "undefined",
        hasServiceWorker: "serviceWorker" in navigator,
        hasDigest: typeof crypto?.subtle?.digest === "function",
    };
}
