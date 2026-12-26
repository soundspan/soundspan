import { useMemo } from "react";
import { useFeatures } from "@/lib/features-context";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import { ownStreamingMatch, toMatchTarget } from "../discoverTrackPlayback";
import type { DiscoverResult } from "../types";
import { useSearchTrackMatches } from "./useSearchTrackMatches";

/** One external song and the stable key of its row. */
export interface DiscoverRow {
    track: DiscoverResult;
    key: string;
}

/**
 * Resolve the streaming copy of each song. Pass only the rows to look up. The
 * result can read any row. A match comes from a preferred service.
 */
export function useStreamingMatches(rows: readonly DiscoverRow[]) {
    const { streamingServiceOrder } = useFeatures();
    const targets = useMemo(
        () =>
            rows.flatMap(
                ({ track, key }) =>
                    toMatchTarget(track, key, streamingServiceOrder) ?? [],
            ),
        [rows, streamingServiceOrder],
    );
    const { matchOf } = useSearchTrackMatches(targets);
    return (track: DiscoverResult, key: string): SearchProviderMatch | null => {
        const target = toMatchTarget(track, key, streamingServiceOrder);
        const match = target && matchOf(target);
        return match ?? ownStreamingMatch(track, streamingServiceOrder);
    };
}
