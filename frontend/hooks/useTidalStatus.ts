"use client";

import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { frontendLogger } from "@/lib/logger";
import {
    isRemoteProviderConnected,
    PROVIDER_STATUS_POSITIVE_TTL_MS,
    PROVIDER_STATUS_NEGATIVE_TTL_MS,
    type RemoteProviderStatus,
} from "@/lib/providerStatus";
import { queryKeys } from "@/lib/queryKeys";

async function readStatus(
    signal: AbortSignal,
): Promise<RemoteProviderStatus | null> {
    try {
        const status = await api.getTidalStreamingStatus(signal);
        if (
            typeof status?.enabled === "boolean" &&
            typeof status.available === "boolean" &&
            typeof status.authenticated === "boolean"
        ) {
            return {
                enabled: status.enabled,
                available: status.available,
                authenticated: status.authenticated,
            };
        }
    } catch {
        signal.throwIfAborted();
    }
    frontendLogger
        .child("TidalStatus")
        .warn("Cannot confirm TIDAL availability");
    return null;
}

/** Share a bounded TIDAL status read across the current listener's views. */
export function useTidalStatus() {
    const { user, isAuthenticated, isLoading } = useAuth();
    const userId = (isAuthenticated && user?.id) || "";
    const result = useQuery({
        queryKey: queryKeys.tidalStreamingStatus(userId),
        enabled: !!userId,
        queryFn: ({ signal }) => readStatus(signal),
        retry: false,
        staleTime: (query) =>
            isRemoteProviderConnected(query.state.data ?? undefined, true)
                ? PROVIDER_STATUS_POSITIVE_TTL_MS
                : PROVIDER_STATUS_NEGATIVE_TTL_MS,
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
    });
    const status =
        userId && !result.isFetching ? (result.data ?? undefined) : undefined;
    return {
        userId,
        status,
        available: isRemoteProviderConnected(status, true),
        isStatusResolved: !isLoading && (!userId || !result.isFetching),
        checkedAt: result.dataUpdatedAt,
    };
}

/** Retire old reads before refreshing the listener's views after an account change. */
export function useRefreshTidalStatus() {
    const { user } = useAuth();
    const userId = user?.id;
    const client = useQueryClient();
    return useCallback(() => {
        if (!userId) return;
        client.removeQueries({ queryKey: queryKeys.browseTidalAll() });
        client.removeQueries({
            queryKey: queryKeys.providerMatches("tidal", userId),
        });
        void client.resetQueries({
            queryKey: queryKeys.tidalStreamingStatus(userId),
            exact: true,
        });
    }, [client, userId]);
}
