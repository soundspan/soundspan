"use client";

import { useMemo } from "react";
import {
    skipToken,
    useMutation,
    useQuery,
    useQueryClient,
    type QueryClient,
} from "@tanstack/react-query";
import { api } from "@/lib/api";
import { hasApiErrorStatus } from "@/lib/api/core";
import type { ListeningPreferences } from "@/lib/api/listeningPreferences";
import { queryKeys } from "@/lib/queryKeys";
import {
    draftFromSaved,
    markRejected,
    toChoicesInput,
    type TasteDraft,
} from "../tasteDraft";

/** Read the listener's setup status and saved choices. */
export function useListeningPreferences(userId: string | undefined) {
    return useQuery({
        queryKey: queryKeys.listeningPreferences(userId ?? ""),
        queryFn: userId
            ? ({ signal }) => api.getListeningPreferences(signal)
            : skipToken,
    });
}

/** Stop reads that started before a write, so an old reply cannot land last. */
function cancelPreferenceReads(client: QueryClient, userId: string) {
    return client.cancelQueries({
        queryKey: queryKeys.listeningPreferences(userId),
    });
}

/** Refresh the surfaces that saved choices steer. */
function refreshRecommendations(client: QueryClient) {
    void client.invalidateQueries({ queryKey: queryKeys.recommendationsAll() });
    void client.invalidateQueries({
        queryKey: queryKeys.radioMosaicType("favorites"),
    });
}

/**
 * Hold the unsaved picks of one account. They survive navigation and failed
 * saves. Signing in or out clears the query cache and the draft with it.
 */
export function useTasteDraft(userId: string, saved: ListeningPreferences) {
    const client = useQueryClient();
    const queryKey = queryKeys.listeningPreferencesDraft(userId);
    const { data } = useQuery<TasteDraft>({
        queryKey,
        queryFn: skipToken,
        staleTime: Infinity,
        gcTime: Infinity,
    });
    const initial = useMemo(() => draftFromSaved(saved), [saved]);
    return {
        draft: data ?? initial,
        // Update the stored draft, not the rendered one: two quick presses can
        // land before the next render.
        updateDraft: (update: (current: TasteDraft) => TasteDraft) =>
            client.setQueryData<TasteDraft>(queryKey, (current) =>
                update(current ?? initial),
            ),
    };
}

function rejectedData(error: unknown): Record<string, unknown> | null {
    if (!hasApiErrorStatus(error, 409) || !("data" in error)) return null;
    const { data } = error;
    return data && typeof data === "object" ? { ...data } : null;
}

/**
 * Save the draft. A failure keeps it and marks picks the server rejected.
 * Edits made during a save stay in the draft. A reply that arrives after an
 * account switch changes nothing.
 */
export function useSaveListeningPreferences(userId: string) {
    const client = useQueryClient();
    const draftKey = queryKeys.listeningPreferencesDraft(userId);
    return useMutation({
        mutationFn: (draft: TasteDraft) =>
            api.saveListeningPreferences(toChoicesInput(draft)),
        onMutate: () => ({ isCurrent: api.captureSession() }),
        onSuccess: async (saved, draft, { isCurrent }) => {
            await cancelPreferenceReads(client, userId);
            if (!isCurrent()) return;
            client.setQueryData(queryKeys.listeningPreferences(userId), saved);
            if (client.getQueryData(draftKey) === draft) {
                client.removeQueries({ queryKey: draftKey });
            }
            refreshRecommendations(client);
        },
        onError: (error, draft, context) => {
            const data = rejectedData(error);
            if (!data || !context?.isCurrent()) return;
            const latest = client.getQueryData<TasteDraft>(draftKey) ?? draft;
            client.setQueryData(draftKey, markRejected(latest, data));
        },
    });
}

/** Dismiss the prompt for this account on every device. */
export function useSkipListeningPreferences(userId: string) {
    const client = useQueryClient();
    return useMutation({
        mutationFn: () => api.skipListeningPreferences(),
        onSuccess: async () => {
            await cancelPreferenceReads(client, userId);
            client.removeQueries({
                queryKey: queryKeys.listeningPreferencesDraft(userId),
            });
            await client.invalidateQueries({
                queryKey: queryKeys.listeningPreferences(userId),
            });
        },
    });
}

/** Clear every saved choice and the draft. */
export function useResetListeningPreferences(userId: string) {
    const client = useQueryClient();
    return useMutation({
        mutationFn: () => api.resetListeningPreferences(),
        onSuccess: async () => {
            await cancelPreferenceReads(client, userId);
            client.removeQueries({
                queryKey: queryKeys.listeningPreferencesDraft(userId),
            });
            refreshRecommendations(client);
            await client.invalidateQueries({
                queryKey: queryKeys.listeningPreferences(userId),
            });
        },
    });
}
