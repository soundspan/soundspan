"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { DiscoverTrackRow } from "@/features/search/components/DiscoverTrackRow";
import {
    discoverArtistHref,
    isPlayableRow,
    toDiscoverPlaybackTrack,
} from "@/features/search/discoverTrackPlayback";
import {
    type DiscoverRow,
    useStreamingMatches,
} from "@/features/search/hooks/useStreamingMatches";
import type { DiscoverResult } from "@/features/search/types";
import { useNearViewport } from "@/hooks/useNearViewport";
import type { TrendingSong } from "@/lib/api/recommendations";
import { useAudioControls } from "@/lib/audio-controls-context";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";

/** Three rows of three songs on a wide screen. */
const COLLAPSED_COUNT = 9;
const NO_ROWS: DiscoverRow[] = [];

function toDiscoverRow(song: TrendingSong): DiscoverRow {
    const { libraryTrack } = song;
    return {
        key: `trending-${song.id}`,
        track: {
            type: "track",
            id: song.id,
            name: song.title,
            artist: song.artist,
            album: song.album,
            durationSec: song.durationSec,
            isrc: song.isrc,
            image: libraryTrack?.album.coverArt || song.coverUrl || undefined,
            libraryTrack: libraryTrack ?? undefined,
        },
    };
}

/**
 * Songs of the chart. A song plays from the library, a linked server or a
 * streaming service, and the ones after it follow. Streaming copies are looked
 * up for the songs on display once they come near the viewport.
 */
export function TrendingSongs({ songs }: { songs: TrendingSong[] }) {
    const router = useRouter();
    const { playTracks } = useAudioControls();
    const { ref, isNear } = useNearViewport<HTMLDivElement>(true);
    const [isExpanded, setIsExpanded] = useState(false);
    const rows = useMemo(
        () =>
            songs
                .slice(0, isExpanded ? songs.length : COLLAPSED_COUNT)
                .map(toDiscoverRow),
        [songs, isExpanded],
    );
    const matchOf = useStreamingMatches(isNear ? rows : NO_ROWS);

    const activate = (
        track: DiscoverResult,
        rowKey: string,
        match: SearchProviderMatch | null,
    ) => {
        if (isPlayableRow(track, match)) {
            const start = rows.findIndex(({ key }) => key === rowKey);
            const queue = rows.slice(start).flatMap((row) => {
                const copy = matchOf(row.track, row.key);
                return isPlayableRow(row.track, copy)
                    ? [toDiscoverPlaybackTrack(row.track, row.key, copy)]
                    : [];
            });
            playTracks(queue, 0);
            return;
        }
        const artistHref = discoverArtistHref(track);
        if (artistHref) router.push(artistHref);
    };

    return (
        <div ref={ref}>
            <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2 xl:grid-cols-3">
                {rows.map(({ track, key }, index) => (
                    <DiscoverTrackRow
                        key={key}
                        track={track}
                        rowKey={key}
                        index={index}
                        match={matchOf(track, key)}
                        onActivate={activate}
                    />
                ))}
            </div>
            {songs.length > COLLAPSED_COUNT && (
                <Button
                    variant="ghost"
                    className="mt-1 text-sm"
                    aria-expanded={isExpanded}
                    onClick={() => setIsExpanded((current) => !current)}
                >
                    {isExpanded ? "Show less" : "Show more"}
                </Button>
            )}
        </div>
    );
}
