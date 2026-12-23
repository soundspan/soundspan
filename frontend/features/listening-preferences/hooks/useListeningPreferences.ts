"use client";

import { useMemo } from "react";
import {
    skipToken,
    useIsMutating,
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

/**
 * Refresh the surfaces that saved choices steer. Reads in flight were computed
 * from the old choices, so stop them first.
 */
async function refreshRecommendations(client: QueryClient) {
    const affected = [
        queryKeys.recommendationsAll(),
        queryKeys.radioMosaicType("favorites"),
    ];
    await Promise.all(
        affected.map((queryKey) => client.cancelQueries({ queryKey })),
    );
    for (const queryKey of affected) {
        void client.invalidateQueries({ queryKey });
    }
}

/**
 * Shared mutation options. Writes of one listener run in order, and the key
 * lets every mounted control see a write that another view started.
 */
function writeOptions(userId: string) {
    return {
        mutationKey: queryKeys.listeningPreferencesWrite(userId),
        scope: { id: `listening-preferences:${userId}` },
        // Fail at once while offline. A paused write would replay on reconnect
        // and could undo choices saved on another device meanwhile.
        networkMode: "always" as const,
        onMutate: () => ({ isCurrent: api.captureSession() }),
    };
}

/** Whether a save, skip or reset of this listener is pending anywhere. */
export function useIsWritingPreferences(userId: string): boolean {
    return (
        useIsMutating({
            mutationKey: queryKeys.listeningPreferencesWrite(userId),
        }) > 0
    );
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
        ...writeOptions(userId),
        mutationFn: (draft: TasteDraft) =>
            api.saveListeningPreferences(toChoicesInput(draft)),
        onSuccess: async (saved, draft, { isCurrent }) => {
            await cancelPreferenceReads(client, userId);
            if (!isCurrent()) return;
            client.setQueryData(queryKeys.listeningPreferences(userId), saved);
            if (client.getQueryData(draftKey) === draft) {
                client.removeQueries({ queryKey: draftKey });
            }
            await refreshRecommendations(client);
        },
        onError: (error, draft, context) => {
            const data = rejectedData(error);
            if (!data || !context?.isCurrent()) return;
            const latest = client.getQueryData<TasteDraft>(draftKey) ?? draft;
            client.setQueryData(draftKey, markRejected(latest, data));
        },
    });
}

/**
 * Write a known result, then confirm it with the server. The cached result
 * stays if that read fails, so old choices cannot return.
 */
function applyKnownResult(
    client: QueryClient,
    userId: string,
    update: (
        current: ListeningPreferences | undefined,
    ) => ListeningPreferences | undefined,
) {
    const queryKey = queryKeys.listeningPreferences(userId);
    client.setQueryData<ListeningPreferences>(queryKey, update);
    client.removeQueries({
        queryKey: queryKeys.listeningPreferencesDraft(userId),
    });
    void client.invalidateQueries({ queryKey });
}

/** Dismiss the prompt for this account on every device. */
export function useSkipListeningPreferences(userId: string) {
    const client = useQueryClient();
    return useMutation({
        ...writeOptions(userId),
        mutationFn: () => api.skipListeningPreferences(),
        onSuccess: async (_result, _input: void, { isCurrent }) => {
            await cancelPreferenceReads(client, userId);
            if (!isCurrent()) return;
            applyKnownResult(client, userId, (current) =>
                current?.status === "PENDING"
                    ? { ...current, status: "SKIPPED" }
                    : current,
            );
        },
    });
}

/** Clear every saved choice and the draft. */
export function useResetListeningPreferences(userId: string) {
    const client = useQueryClient();
    return useMutation({
        ...writeOptions(userId),
        mutationFn: () => api.resetListeningPreferences(),
        onSuccess: async (_result, _input: void, { isCurrent }) => {
            await cancelPreferenceReads(client, userId);
            if (!isCurrent()) return;
            applyKnownResult(client, userId, () => ({
                status: "SKIPPED",
                artists: [],
                genres: [],
            }));
            await refreshRecommendations(client);
        },
    });
}
