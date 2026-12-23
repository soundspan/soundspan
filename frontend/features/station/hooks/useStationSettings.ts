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

/** Unsaved tuning. Every edit gets the next revision. */
interface TuningDraft {
    settings: StationSettings;
    revision: number;
}

/** Save tuning in order, then apply it to the running station. */
function useSaveSettings(
    userId: string,
    onSettled: (revision: number) => void,
) {
    const client = useQueryClient();
    const { retune } = useStation();
    const queryKey = queryKeys.stationSettings(userId);
    return useMutation({
        mutationKey: queryKeys.stationSettingsWrite(userId),
        scope: { id: `station-settings:${userId}` },
        // Fail at once while offline. A paused save would replay old tuning.
        networkMode: "always",
        onMutate: () => ({ isCurrent: api.captureSession() }),
        mutationFn: ({ settings }: TuningDraft) =>
            api.saveStationSettings(settings),
        onSuccess: async (saved, _draft, { isCurrent }) => {
            // A read that started before the write must not land last.
            await client.cancelQueries({ queryKey });
            if (!isCurrent()) return;
            client.setQueryData(queryKey, saved);
            retune(saved.sources);
        },
        onError: (_error, _draft, context) => {
            if (!context?.isCurrent()) return;
            toast.error("Could not save your station settings", {
                id: "station-settings",
            });
        },
        onSettled: (_saved, _error, { revision }) => onSettled(revision),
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

/** Hold the newest edit until its own save settles. */
function useTuningDraft() {
    const { holdTuning } = useStation();
    const [draft, setDraft] = useState<TuningDraft | null>(null);
    const latest = useRef<{ revision: number; release: () => void }>({
        revision: 0,
        release: () => {},
    });
    const edit = useCallback(
        (settings: StationSettings): TuningDraft => {
            const release = holdTuning();
            latest.current.release();
            const revision = latest.current.revision + 1;
            latest.current = { revision, release };
            const next = { settings, revision };
            setDraft(next);
            return next;
        },
        [holdTuning],
    );
    const settle = useCallback((revision: number) => {
        // A newer edit is still waiting for its own save.
        if (revision !== latest.current.revision) return;
        setDraft(null);
        latest.current.release();
    }, []);
    return { draft, edit, settle };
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
    const { draft, edit, settle } = useTuningDraft();
    const schedule = useDebouncedTask();
    const { mutate } = useSaveSettings(userId, settle);
    const settings = draft?.settings ?? data;

    const update = (change: Partial<StationSettings>) => {
        if (!settings) return;
        const next = edit({ ...settings, ...change });
        const isCurrent = api.captureSession();
        schedule(() => {
            if (isCurrent()) mutate(next);
            else settle(next.revision);
        });
    };
    return { settings, isError, refetch, update };
}
