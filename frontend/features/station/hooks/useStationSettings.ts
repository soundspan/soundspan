"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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

/** Save tuning in order, then apply it to the running station. */
function useSaveSettings(userId: string, onSettled: () => void) {
    const client = useQueryClient();
    const { retune } = useStation();
    const queryKey = queryKeys.stationSettings(userId);
    return useMutation({
        mutationKey: queryKeys.stationSettingsWrite(userId),
        scope: { id: `station-settings:${userId}` },
        // Fail at once while offline. A paused save would replay old tuning.
        networkMode: "always",
        onMutate: () => ({ isCurrent: api.captureSession() }),
        mutationFn: (settings: StationSettings) =>
            api.saveStationSettings(settings),
        onSuccess: async (saved, _settings, { isCurrent }) => {
            // A read that started before the write must not land last.
            await client.cancelQueries({ queryKey });
            if (!isCurrent()) return;
            client.setQueryData(queryKey, saved);
            retune(saved.sources);
        },
        onError: (_error, _settings, context) => {
            if (!context?.isCurrent()) return;
            toast.error("Could not save your station settings", {
                id: "station-settings",
            });
        },
        onSettled,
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
    const isScheduled = useCallback(() => pending.current !== null, []);
    useEffect(() => flush, [flush]);
    return { schedule, isScheduled };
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
    const [draft, setDraft] = useState<StationSettings | null>(null);
    const { schedule, isScheduled } = useDebouncedTask();
    const clearDraft = useCallback(() => {
        // Edits made during the save are still waiting for their own save.
        if (!isScheduled()) setDraft(null);
    }, [isScheduled]);
    const { mutate } = useSaveSettings(userId, clearDraft);
    const settings = draft ?? data;

    const update = (change: Partial<StationSettings>) => {
        if (!settings) return;
        const next = { ...settings, ...change };
        setDraft(next);
        const isCurrent = api.captureSession();
        schedule(() => {
            if (isCurrent()) mutate(next);
        });
    };
    return { settings, isError, refetch, update };
}
