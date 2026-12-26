"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Virtuoso, type ListRange } from "react-virtuoso";
import { useAudioControls } from "@/lib/audio-controls-context";
import { isAndroidTV } from "@/lib/tv-utils";
import {
    discoverArtistHref,
    isPlayableRow,
    toDiscoverPlaybackTrack,
} from "../discoverTrackPlayback";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import {
    type DiscoverRow,
    useStreamingMatches,
} from "../hooks/useStreamingMatches";
import type { DiscoverResult } from "../types";
import { DiscoverTrackRow } from "./DiscoverTrackRow";

const FIRST_ROWS = 20;
const ROW_HEIGHT = 64;
// Match songs once scrolling pauses, not for every row that passes by.
const SCROLL_PAUSE_MS = 150;

interface DiscoverTracksListProps {
    tracks: DiscoverResult[];
    limit?: number | null;
    /** Mount only the rows near the screen. For lists that grow on scroll. */
    windowed?: boolean;
}

function rowKey(track: DiscoverResult, index: number): string {
    return `discover-track-${track.id || track.name}-${index}`;
}

/** Follow the rows on screen after each pause in scrolling. */
function useVisibleRange() {
    const [scrolledTo, setScrolledTo] = useState<ListRange>({
        startIndex: 0,
        endIndex: FIRST_ROWS - 1,
    });
    const [range, setRange] = useState(scrolledTo);
    useEffect(() => {
        const timer = setTimeout(() => setRange(scrolledTo), SCROLL_PAUSE_MS);
        return () => clearTimeout(timer);
    }, [scrolledTo]);
    return { range, onRangeChange: setScrolledTo };
}

/** The rows on screen, or all rows without a range. */
function useRowsInRange(
    tracks: DiscoverResult[],
    range: ListRange | null,
): DiscoverRow[] {
    return useMemo(() => {
        const first = range?.startIndex ?? 0;
        const last = range?.endIndex ?? tracks.length - 1;
        return tracks.slice(first, last + 1).map((track, offset) => ({
            track,
            key: rowKey(track, first + offset),
        }));
    }, [tracks, range]);
}

/**
 * Renders songs from outside the library. Songs that a streaming service has
 * play in place. Other rows open the artist page.
 */
export function DiscoverTracksList({
    tracks,
    limit = 10,
    windowed = false,
}: DiscoverTracksListProps) {
    const router = useRouter();
    const { playTracks } = useAudioControls();
    // D-pad navigation walks the mounted rows, so a TV mounts all of them.
    const [isTV] = useState(isAndroidTV);
    const isWindowed = windowed && !isTV;
    const [scrollParent, setScrollParent] = useState<HTMLElement | null>(null);
    const findScrollParent = useCallback((node: HTMLDivElement | null) => {
        setScrollParent(
            node?.closest<HTMLElement>("[data-app-scroll-container]") ?? null,
        );
    }, []);
    const { range, onRangeChange } = useVisibleRange();

    const visibleTracks = useMemo(
        () => (limit === null ? tracks : tracks.slice(0, limit)),
        [tracks, limit],
    );
    const matchOf = useStreamingMatches(
        useRowsInRange(visibleTracks, isWindowed ? range : null),
    );

    const handleActivate = useCallback(
        (
            track: DiscoverResult,
            key: string,
            match: SearchProviderMatch | null,
        ) => {
            if (isPlayableRow(track, match)) {
                playTracks([toDiscoverPlaybackTrack(track, key, match)], 0);
                return;
            }
            const artistHref = discoverArtistHref(track);
            if (artistHref) router.push(artistHref);
        },
        [playTracks, router],
    );

    if (tracks.length === 0) return null;

    const renderRow = (index: number) => {
        const track = visibleTracks[index];
        const key = rowKey(track, index);
        return (
            <DiscoverTrackRow
                key={key}
                track={track}
                rowKey={key}
                index={index}
                match={matchOf(track, key)}
                onActivate={handleActivate}
            />
        );
    };

    if (isWindowed) {
        return (
            <div ref={findScrollParent}>
                <Virtuoso
                    totalCount={visibleTracks.length}
                    initialItemCount={Math.min(
                        visibleTracks.length,
                        FIRST_ROWS,
                    )}
                    defaultItemHeight={ROW_HEIGHT}
                    itemContent={renderRow}
                    rangeChanged={onRangeChange}
                    {...(scrollParent
                        ? { customScrollParent: scrollParent }
                        : { useWindowScroll: true })}
                />
            </div>
        );
    }

    return (
        <div className="space-y-1" data-tv-section="search-discover-tracks">
            {visibleTracks.map((_, index) => renderRow(index))}
        </div>
    );
}
