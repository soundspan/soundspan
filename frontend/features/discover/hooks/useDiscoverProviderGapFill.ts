import { useMemo } from "react";
import { useDiscoverMatches } from "@/hooks/useProviderMatches";
import {
    isSearchableCandidate,
    matchCandidate,
    MAX_MATCH_TRACKS,
    type ProviderMatches,
} from "@/lib/providerMatches";
import type { DiscoverTrack } from "../types";

function discoverCandidates(tracks: DiscoverTrack[]) {
    const candidates = [];
    for (let i = 0; i < MAX_MATCH_TRACKS && i < tracks.length; i++) {
        const track = tracks[i];
        if (track.available !== false) continue;
        const { id, title, duration, artist, album } = track;
        const candidate = matchCandidate(
            { id, title, duration },
            i,
            artist,
            album,
        );
        if (isSearchableCandidate(candidate)) candidates.push(candidate);
    }
    const recheckKey = candidates.length
        ? JSON.stringify(candidates)
        : undefined;
    return { candidates, recheckKey };
}

function localTrack(track: DiscoverTrack): DiscoverTrack {
    if (
        track.sourceType === "local" &&
        track.streamSource === undefined &&
        track.tidalTrackId === undefined &&
        track.youtubeVideoId === undefined
    ) {
        return track;
    }
    return {
        ...track,
        sourceType: "local",
        streamSource: undefined,
        tidalTrackId: undefined,
        youtubeVideoId: undefined,
    };
}

/** Apply only validated hits at unavailable positions. Keep the playlist metadata and order. */
export function applyDiscoverProviderGapFill(
    source: DiscoverTrack[],
    tidal?: ProviderMatches,
    youtube?: ProviderMatches,
) {
    const tracks = source.slice();
    const providerCounts = { local: tracks.length, tidal: 0, youtube: 0 };
    for (let i = 0; i < MAX_MATCH_TRACKS && i < tracks.length; i++) {
        const track = localTrack(tracks[i]);
        const match =
            track.available === false
                ? (tidal?.[i] ?? youtube?.[i])
                : undefined;
        if (!match) {
            tracks[i] = track;
            continue;
        }
        const sourceType = match.streamSource;
        tracks[i] = {
            ...track,
            ...match,
            sourceType,
            duration: track.duration,
        };
        providerCounts.local--;
        providerCounts[sourceType]++;
    }
    return { tracks, providerCounts };
}

/** Resolve Discover Weekly gaps for the signed-in listener, preferring TIDAL over public matches. */
export function useDiscoverProviderGapFill(input: DiscoverTrack[] | undefined) {
    const tracks = useMemo(() => input ?? [], [input]);
    const gaps = useMemo(() => discoverCandidates(tracks), [tracks]);
    const tidal = useDiscoverMatches("tidal", gaps);
    const youtube = useDiscoverMatches("youtube", gaps);
    const isMatching = tidal.isMatching || youtube.isMatching;
    const result = useMemo(
        () =>
            applyDiscoverProviderGapFill(
                tracks,
                tidal.matches,
                tidal.isMatching ? undefined : youtube.matches,
            ),
        [tracks, tidal.matches, tidal.isMatching, youtube.matches],
    );
    return { ...result, isMatching };
}
