"use client";

import { useCallback, useEffect, useReducer, useRef } from "react";
import {
    skipToken,
    useMutation,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { StationSettings } from "@/lib/api/station";
import { queryKeys } from "@/lib/queryKeys";
import { useStation } from "@/lib/station/station-context";

/** Time without a change before the tuning is saved. */
const SAVE_DELAY_MS = 500;

/**
 * Unsaved tuning of one listener. It lives in the query cache, so leaving the
 * page during a save keeps it. Signing in or out clears that cache.
 */
interface TuningDraft {
    /** Only what the listener changed. The rest follows the stored values. */
    changes: Partial<StationSettings>;
    /** Stored values at the time of the edit, in case the cache lost them. */
    stored: StationSettings;
    /** Grows with every edit. */
    revision: number;
    /** Lets a waiting station start. */
    release: () => void;
}

function useTuningDraft(userId: string) {
    const client = useQueryClient();
    const { holdTuning } = useStation();
    const queryKey = queryKeys.stationSettingsDraft(userId);
    const { data: draft } = useQuery<TuningDraft | null>({
        queryKey,
        queryFn: skipToken,
        staleTime: Infinity,
        gcTime: Infinity,
    });
    // The cache notifies in a later task. A slider must follow the pointer.
    const [, showNow] = useReducer((count: number) => count + 1, 0);
    const read = () => client.getQueryData<TuningDraft | null>(queryKey);
    const edit = (
        stored: StationSettings,
        change: Partial<StationSettings>,
    ) => {
        const before = read();
        const release = holdTuning();
        client.setQueryData<TuningDraft>(queryKey, {
            changes: { ...before?.changes, ...change },
            stored,
            revision: (before?.revision ?? 0) + 1,
            release,
        });
        before?.release();
        showNow();
    };
    /** Forget the draft, unless a newer edit still waits for its own save. */
    const settle = (saved: TuningDraft) => {
        if (read()?.revision !== saved.revision) return;
        // Null tells every mounted view. Removing the entry would not.
        client.setQueryData(queryKey, null);
        saved.release();
    };
    return { draft, read, edit, settle };
}

/**
 * Save the newest tuning and apply it to the running station. Saves of one
 * listener run in order. A save without anything left to store does nothing.
 */
function useSaveSettings(
    userId: string,
    { read, settle }: ReturnType<typeof useTuningDraft>,
) {
    const client = useQueryClient();
    const { retune } = useStation();
    const queryKey = queryKeys.stationSettings(userId);
    return useMutation({
        mutationKey: queryKeys.stationSettingsWrite(userId),
        scope: { id: `station-settings:${userId}` },
        // Fail at once while offline. A paused save would replay old tuning.
        networkMode: "always",
        mutationFn: async (isCurrent: () => boolean) => {
            const draft = read();
            if (!draft || !isCurrent()) return;
            try {
                const stored =
                    client.getQueryData<StationSettings>(queryKey) ??
                    draft.stored;
                const saved = await api.saveStationSettings({
                    ...stored,
                    ...draft.changes,
                });
                // A read that started before the write must not land last.
                await client.cancelQueries({ queryKey });
                if (!isCurrent()) return;
                client.setQueryData(queryKey, saved);
                retune(saved.sources);
            } finally {
                settle(draft);
            }
        },
        onError: (_error, isCurrent) => {
            if (!isCurrent()) return;
            toast.error("Could not save your station settings", {
                id: "station-settings",
            });
        },
    });
}

/** Run the last scheduled task after a pause, or at once on unmount. */
function useDebouncedTask() {
    const pending = useRef<{
        timer: ReturnType<typeof setTimeout>;
        run: () => void;
    } | null>(null);
    const flush = useCallback(() => {
        const task = pending.current;
        if (!task) return;
        pending.current = null;
        clearTimeout(task.timer);
        task.run();
    }, []);
    const schedule = useCallback(
        (run: () => void) => {
            if (pending.current) clearTimeout(pending.current.timer);
            pending.current = { timer: setTimeout(flush, SAVE_DELAY_MS), run };
        },
        [flush],
    );
    useEffect(() => flush, [flush]);
    return schedule;
}

/**
 * The listener's tuning with unsaved edits on top. Edits are saved after a
 * short pause. A failed save returns to the stored values.
 */
export function useStationSettings(userId: string) {
    const { data, isError, refetch } = useQuery({
        queryKey: queryKeys.stationSettings(userId),
        queryFn: userId
            ? ({ signal }) => api.getStationSettings(signal)
            : skipToken,
    });
    const tuning = useTuningDraft(userId);
    const schedule = useDebouncedTask();
    const { mutate } = useSaveSettings(userId, tuning);
    const settings = data && { ...data, ...tuning.draft?.changes };

    const update = (change: Partial<StationSettings>) => {
        if (!data) return;
        tuning.edit(data, change);
        const isCurrent = api.captureSession();
        schedule(() => mutate(isCurrent));
    };
    return { settings, isError, refetch, update };
}
