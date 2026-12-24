import { type SongFacts, SongIndex } from "./songIdentity";
import type { DiscoverResult } from "./types";

/** Any song row with a title and an album artist (library or streaming). */
export interface SongKeySource {
    title: string;
    duration?: number;
    album?: { artist?: { name: string } };
}

/** Read the facts that identify an external song. */
export function toSongFacts(track: DiscoverResult): SongFacts {
    return {
        title: track.name,
        artist: track.artist ?? "",
        durationSec: track.durationSec,
        isrc: track.isrc,
    };
}

/**
 * Drop external songs that the library results or the viewer's liked streaming
 * songs already show. External rows without an artist cannot be safely compared
 * and are kept. The decision uses the first known facts of a row, so a row on
 * screen stays when a slower catalog adds its length. A hidden row appears when
 * its length shows another recording. It then follows the rows of that time.
 */
export function dedupeDiscoverTracks(
    discoverTracks: DiscoverResult[],
    libraryTracks: ReadonlyArray<SongKeySource>,
): DiscoverResult[] {
    if (discoverTracks.length === 0 || libraryTracks.length === 0) {
        return discoverTracks;
    }
    const shown = new SongIndex((track: SongKeySource) => ({
        title: track.title,
        artist: track.album?.artist?.name ?? "",
        durationSec: track.duration,
    }));
    libraryTracks.forEach((track) => shown.add(track));
    const isShown = (facts: SongFacts) => shown.find(facts) !== undefined;
    return discoverTracks
        .flatMap((track) => {
            const { step = 0, lengthStep } = track;
            const facts = toSongFacts(track);
            if (!track.artist || !isShown(track.firstFacts ?? facts))
                return [{ track, place: step }];
            return lengthStep !== undefined && !isShown(facts)
                ? [{ track, place: lengthStep + 0.5 }]
                : [];
        })
        .sort((a, b) => a.place - b.place)
        .map(({ track }) => track);
}
