"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { api } from "@/lib/api";
import type { StationBatchRequest } from "@/lib/api/station";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import { requestStationBatch, type StationRefillResult } from "./stationRefill";

/** The one station request that can be in flight. */
export interface StationLoader {
    isBusy: () => boolean;
    /** Drop the request in flight and every start that waits. */
    cancel: () => void;
    /** Return a check that stays true until the next `cancel`. */
    captureIntent: () => () => boolean;
    /**
     * Load a batch. The reply is stale after `cancel`, a second call or an
     * account change. Every station and tuning change cancels.
     */
    load: (request: StationBatchRequest) => Promise<StationRefillResult>;
}

/** Wait, or return early when the request is cancelled. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        }
        signal.addEventListener("abort", done);
        if (signal.aborted) done();
    });
}

/** Load batches one at a time and drop replies that nobody waits for. */
export function useStationLoader(): StationLoader {
    const storage = usePlaybackStorage();
    const active = useRef<AbortController | null>(null);
    const isBusy = useCallback(() => active.current !== null, []);
    const cancels = useRef(0);
    const abort = useCallback(() => {
        active.current?.abort();
        active.current = null;
    }, []);
    const cancel = useCallback(() => {
        cancels.current += 1;
        abort();
    }, [abort]);
    const captureIntent = useCallback(() => {
        const taken = cancels.current;
        return () => taken === cancels.current && storage.isCurrent();
    }, [storage]);
    const load = useCallback<StationLoader["load"]>(
        async (request) => {
            abort();
            const controller = new AbortController();
            const { signal } = controller;
            active.current = controller;
            const result = await requestStationBatch({
                load: () => api.getNextStationTracks(request, signal),
                isCurrent: () =>
                    active.current === controller && storage.isCurrent(),
                wait: (ms) => pause(ms, signal),
            });
            if (active.current === controller) active.current = null;
            return result;
        },
        [abort, storage],
    );
    useEffect(() => cancel, [cancel]);
    return useMemo(
        () => ({ isBusy, cancel, captureIntent, load }),
        [isBusy, cancel, captureIntent, load],
    );
}
