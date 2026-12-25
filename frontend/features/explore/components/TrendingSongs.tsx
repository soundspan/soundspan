"use client";

import { useMemo } from "react";
import { useRouter } from "next/navigation";
import {
    CarouselItem,
    HorizontalCarousel,
} from "@/components/ui/HorizontalCarousel";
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

const ROWS_PER_COLUMN = 4;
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

function toColumns(rows: DiscoverRow[]): DiscoverRow[][] {
    const count = Math.ceil(rows.length / ROWS_PER_COLUMN);
    return Array.from({ length: count }, (_, column) =>
        rows.slice(column * ROWS_PER_COLUMN, (column + 1) * ROWS_PER_COLUMN),
    );
}

/**
 * Songs of the chart in columns that scroll sideways. A song plays from the
 * library, a linked server or a streaming service, and the ones after it follow.
 * Streaming copies are looked up when the row comes near the viewport.
 */
export function TrendingSongs({ songs }: { songs: TrendingSong[] }) {
    const router = useRouter();
    const { playTracks } = useAudioControls();
    const { ref, isNear } = useNearViewport<HTMLDivElement>(true);
    const rows = useMemo(() => songs.map(toDiscoverRow), [songs]);
    const matchOf = useStreamingMatches(isNear ? rows : NO_ROWS);

    const activate = (track: DiscoverResult, rowKey: string) => {
        const playable = rows.filter((row) =>
            isPlayableRow(row.track, matchOf(row.track, row.key)),
        );
        const start = playable.findIndex(({ key }) => key === rowKey);
        if (start >= 0) {
            const queue = playable.map((row) =>
                toDiscoverPlaybackTrack(
                    row.track,
                    row.key,
                    matchOf(row.track, row.key),
                ),
            );
            playTracks(queue, start);
            return;
        }
        const artistHref = discoverArtistHref(track);
        if (artistHref) router.push(artistHref);
    };

    return (
        <div ref={ref}>
            <HorizontalCarousel>
                {toColumns(rows).map((column, columnIndex) => (
                    <CarouselItem
                        key={column[0].key}
                        className="w-[85%] sm:w-[340px] md:w-[360px] lg:w-[380px]"
                    >
                        {column.map(({ track, key }, index) => (
                            <DiscoverTrackRow
                                key={key}
                                track={track}
                                rowKey={key}
                                index={columnIndex * ROWS_PER_COLUMN + index}
                                match={matchOf(track, key)}
                                onActivate={activate}
                            />
                        ))}
                    </CarouselItem>
                ))}
            </HorizontalCarousel>
        </div>
    );
}
