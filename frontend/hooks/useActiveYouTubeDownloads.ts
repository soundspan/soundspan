import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queryKeys";
import { useAuth } from "@/lib/auth-context";
import {
    resolveAdaptivePollingInterval,
    resolveAdminGatedPollingEnabled,
} from "@/hooks/pollingCadence";
import {
    isActiveYouTubeJob,
    type YouTubeDownloadJob,
} from "@/lib/youtube-bulk-download";

const YT_DOWNLOADS_POLL_ACTIVE_MS = 2_000;
const YT_DOWNLOADS_POLL_IDLE_MS = 20_000;

/** Active YouTube transfers and their polling state. */
export interface UseActiveYouTubeDownloadsReturn {
    /** Active (queued/downloading/processing) jobs only, newest first. */
    jobs: YouTubeDownloadJob[];
    activeCount: number;
    isLoading: boolean;
    isError: boolean;
    refetch: () => Promise<unknown>;
}

/**
 * Poll the YouTube bulk-download job list for the activity panel. Adaptive
 * cadence: fast while downloads are active, slow when idle. Activity handles
 * stop requests for the combined list and refreshes both sources together.
 *
 * Downloads are an admin-only surface (the backend endpoints require the
 * admin role), so polling is disabled entirely for non-admin users.
 */
export function useActiveYouTubeDownloads(
    options: { enabled?: boolean } = {},
): UseActiveYouTubeDownloadsReturn {
    const { user } = useAuth();
    const enabled = resolveAdminGatedPollingEnabled(
        options.enabled,
        user?.role,
    );

    const fetchJobs = useCallback(() => api.getYouTubeDownloads(), []);

    const {
        data: allJobs = [],
        isLoading,
        isError,
        refetch,
    } = useQuery<YouTubeDownloadJob[]>({
        queryKey: queryKeys.activeYouTubeDownloads(user?.id),
        queryFn: fetchJobs,
        enabled,
        staleTime: 1_500,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        refetchInterval: (query) => {
            const data = query.state.data;
            const hasActive = (data ?? []).some(isActiveYouTubeJob);
            return resolveAdaptivePollingInterval({
                enabled,
                hasActiveItems: hasActive,
                activeIntervalMs: YT_DOWNLOADS_POLL_ACTIVE_MS,
                idleIntervalMs: YT_DOWNLOADS_POLL_IDLE_MS,
            });
        },
    });

    const jobs = allJobs.filter(isActiveYouTubeJob);

    return {
        jobs,
        activeCount: jobs.length,
        isLoading,
        isError,
        refetch,
    };
}
