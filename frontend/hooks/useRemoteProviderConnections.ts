"use client";

import { useProviderStatus } from "./useProviderStatus";
import {
    isRemoteProviderConnected,
    type RemoteProviderStatus,
} from "@/lib/providerStatus";
import { useTidalStatus } from "./useTidalStatus";

export { isRemoteProviderConnected, type RemoteProviderStatus };

/** Which streaming providers the current user can play from right now. */
export interface RemoteProviderConnections {
    tidal: boolean;
    youtube: boolean;
    /** True when at least one provider is connected. */
    any: boolean;
}

/** Combines both provider statuses into one connection summary. */
export function deriveRemoteProviderConnections(
    tidal: RemoteProviderStatus | undefined,
    youtube: RemoteProviderStatus | undefined,
): RemoteProviderConnections {
    const tidalConnected = isRemoteProviderConnected(tidal, true);
    const youtubeConnected = isRemoteProviderConnected(youtube, false);
    return {
        tidal: tidalConnected,
        youtube: youtubeConnected,
        any: tidalConnected || youtubeConnected,
    };
}

/**
 * Reports which streaming providers are connected for the current user.
 * Both report "not connected" while their status is loading.
 */
export function useRemoteProviderConnections(): RemoteProviderConnections {
    const tidalStatus = useTidalStatus();
    const ytMusicStatus = useProviderStatus("youtube");
    return deriveRemoteProviderConnections(
        tidalStatus.status,
        ytMusicStatus.status,
    );
}
