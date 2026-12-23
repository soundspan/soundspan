/**
 * Says whether the app can reach its server. The API client, the player and
 * the device library share this one answer.
 */

let isLibraryOffline = false;
const listeners = new Set<() => void>();

/** Enters or leaves the mode in which only saved music is available. */
export function setOfflineLibrary(isOffline: boolean): void {
    if (isLibraryOffline === isOffline) return;
    isLibraryOffline = isOffline;
    listeners.forEach((listener) => listener());
}

/** Calls the listener whenever the answer of this module can change. */
export function subscribeToConnection(listener: () => void): () => void {
    listeners.add(listener);
    window.addEventListener("online", listener);
    window.addEventListener("offline", listener);
    return () => {
        listeners.delete(listener);
        window.removeEventListener("online", listener);
        window.removeEventListener("offline", listener);
    };
}

/** True while the app runs from this device without a server session check. */
export function isOfflineLibrary(): boolean {
    return isLibraryOffline;
}

/** A server on this computer stays reachable without any network. */
function isLoopback(hostname: string): boolean {
    return (
        hostname === "localhost" ||
        hostname.endsWith(".localhost") ||
        hostname === "[::1]" ||
        /^127(\.\d{1,3}){3}$/.test(hostname)
    );
}

/** True when a call to the server cannot succeed. */
export function isServerUnreachable(): boolean {
    if (isLibraryOffline) return true;
    if (typeof navigator === "undefined" || typeof window === "undefined") {
        return false;
    }
    return navigator.onLine === false && !isLoopback(window.location.hostname);
}
