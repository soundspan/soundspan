"use client";

import {
    useProviderStatus,
    useRefreshProviderStatus,
} from "./useProviderStatus";

/** Read the current listener's verified TIDAL connection. */
export function useTidalStatus() {
    return useProviderStatus("tidal");
}

/** Refresh TIDAL after connection changes without touching YouTube Music. */
export function useRefreshTidalStatus() {
    return useRefreshProviderStatus("tidal");
}
