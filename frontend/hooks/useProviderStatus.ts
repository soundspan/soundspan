"use client";

import { useCallback, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { frontendLogger } from "@/lib/logger";
import { queryKeys } from "@/lib/queryKeys";
import {
    isRemoteProviderConnected,
    PROVIDER_STATUS_POSITIVE_TTL_MS,
    providerStatusTtl,
    type RemoteProviderStatus,
    type StreamingProvider,
} from "@/lib/providerStatus";

const statusKey = {
    tidal: queryKeys.tidalStreamingStatus,
    youtube: queryKeys.ytMusicStatus,
};

async function readStatus(
    provider: StreamingProvider,
    signal: AbortSignal,
): Promise<RemoteProviderStatus | null> {
    try {
        const status =
            provider === "tidal"
                ? await api.getTidalStreamingStatus(signal)
                : await api.getYtMusicStatus(signal);
        signal.throwIfAborted();
        if (
            typeof status?.enabled === "boolean" &&
            typeof status.available === "boolean" &&
            typeof status.authenticated === "boolean"
        ) {
            return {
                enabled: status.enabled,
                available: status.available,
                authenticated: status.authenticated,
                credentialsConfigured: status.credentialsConfigured === true,
                oauthConfigured:
                    "oauthConfigured" in status
                        ? status.oauthConfigured === true
                        : undefined,
            };
        }
    } catch {
        signal.throwIfAborted();
    }
    frontendLogger
        .child("ProviderStatus")
        .warn("Cannot confirm provider availability", { provider });
    return null;
}

/** Share a listener's provider status. Public YouTube Music matching needs no personal link. */
export function useProviderStatus(
    provider: StreamingProvider,
    {
        enabled = true,
        requireLink = false,
        trackId,
    }: { enabled?: boolean; requireLink?: boolean; trackId?: string } = {},
) {
    const { user, isAuthenticated, isLoading } = useAuth();
    const userId = (isAuthenticated && user?.id) || "";
    const personal = provider === "tidal" || requireLink;
    const result = useQuery({
        queryKey: statusKey[provider](userId),
        enabled: enabled && !!userId,
        queryFn: ({ signal }) => readStatus(provider, signal),
        retry: false,
        staleTime: (query) => providerStatusTtl(provider, query.state.data),
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
    });
    // A background YouTube check must not interrupt playback. An explicit
    // account change resets the query, so there is no prior status to reuse.
    const checking =
        result.isFetching && (personal || result.data === undefined);
    const status = userId && !checking ? (result.data ?? undefined) : undefined;
    const available = isRemoteProviderConnected(status, personal);
    const previousTrack = useRef(trackId);
    const stale = !!trackId && result.isStale;
    const refresh = result.refetch;
    // A long-lived player can span a provider outage. Retry once on the next
    // track after a negative result expires. Mini and full views share the read.
    useEffect(() => {
        if (previousTrack.current === trackId) return;
        previousTrack.current = trackId;
        if (enabled && userId && stale && !available && !checking)
            void refresh({ cancelRefetch: false });
    }, [available, checking, enabled, refresh, stale, trackId, userId]);
    return {
        userId,
        status,
        available,
        isStatusResolved: !isLoading && (!userId || !checking),
        checkedAt: result.dataUpdatedAt,
    };
}

/** Retire reads and personal data for the changed provider before requesting status again. */
export function useRefreshProviderStatus(provider: StreamingProvider) {
    const { user } = useAuth();
    const userId = user?.id;
    const client = useQueryClient();
    return useCallback(() => {
        if (!userId) return;
        client.removeQueries({
            queryKey:
                provider === "tidal"
                    ? queryKeys.browseTidalAll()
                    : queryKeys.browseYtMusicMixes(),
        });
        client.removeQueries({
            queryKey: queryKeys.providerMatches(provider, userId),
        });
        client.removeQueries({
            queryKey: queryKeys.playbackQuality(userId, provider),
        });
        void client.resetQueries({
            queryKey: statusKey[provider](userId),
            exact: true,
        });
    }, [client, provider, userId]);
}
