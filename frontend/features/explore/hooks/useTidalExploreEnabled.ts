/**
 * Hook that determines whether TIDAL explore content should be shown.
 *
 * Queries the existing TIDAL streaming status endpoint and returns
 * `showTidalExplore: true` only when the service is enabled, available,
 * and the current user has authenticated TIDAL credentials.
 *
 * Defaults to `false` while loading to prevent premature browse queries.
 */

import { useTidalStatus } from "@/hooks/useTidalStatus";
import { isRemoteProviderConnected } from "@/lib/providerStatus";
import { useUserSettingsExplorePrefs } from "./useUserSettingsExplorePrefs";

interface TidalExploreState {
    /** True only when TIDAL is enabled, available, and authenticated. */
    showTidalExplore: boolean;
}

/**
 * Require a usable connection and the listener's Explore preference. A shared
 * account always shows TIDAL, because it hides the card with that preference.
 */
export function deriveTidalExploreEnabled(status: {
    enabled: boolean;
    available: boolean;
    authenticated: boolean;
    isFetched: boolean;
    userSettingEnabled?: boolean;
    sharedAccount?: boolean;
}): boolean {
    if (!status.isFetched) return false;
    return (
        isRemoteProviderConnected(status, true) &&
        (status.sharedAccount === true || status.userSettingEnabled !== false)
    );
}

/**
 * Fetches TIDAL streaming status and derives explore visibility.
 */
export function useTidalExploreEnabled(): TidalExploreState {
    const { status: data, isStatusResolved: isFetched } = useTidalStatus();

    const { showTidalExplore: userSettingEnabled } =
        useUserSettingsExplorePrefs();

    return {
        showTidalExplore: deriveTidalExploreEnabled({
            enabled: data?.enabled ?? false,
            available: data?.available ?? false,
            authenticated: data?.authenticated ?? false,
            isFetched,
            userSettingEnabled,
            sharedAccount: data?.sharedAccount,
        }),
    };
}
