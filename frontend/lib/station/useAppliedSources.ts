"use client";

import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { StationBatch, StationSettings } from "@/lib/api/station";
import { queryKeys } from "@/lib/queryKeys";

/** Take over the source setting that the server used for a batch. */
export type ApplySources = (batch: StationBatch) => void;

/**
 * Keep the cached settings in step with the server. Another device can change
 * them. The controls then show the setting in use, and the next save keeps it.
 */
export function useAppliedSources(userId: string | undefined): ApplySources {
    const client = useQueryClient();
    return useCallback(
        ({ sources }) => {
            if (!userId || sources === null) return;
            const queryKey = queryKeys.stationSettings(userId);
            const cached = client.getQueryData<StationSettings>(queryKey);
            if (!cached) {
                // A read under way can hold the setting from before the change.
                void client
                    .cancelQueries({ queryKey })
                    .then(() => client.invalidateQueries({ queryKey }));
                return;
            }
            if (cached.sources === sources) return;
            client.setQueryData<StationSettings>(queryKey, {
                ...cached,
                sources,
            });
            // The other device can have changed the sliders too.
            void client.invalidateQueries({ queryKey });
        },
        [client, userId],
    );
}
