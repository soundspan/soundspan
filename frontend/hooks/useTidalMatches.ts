import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { PROVIDER_STATUS_POSITIVE_TTL_MS } from "@/lib/providerStatus";
import { queryKeys } from "@/lib/queryKeys";
import {
    loadTidalMatches,
    matchCandidate,
    MAX_MATCH_TRACKS,
    positiveDuration,
    type MatchTrack,
} from "@/lib/tidalMatches";
import { useTidalStatus } from "./useTidalStatus";

interface View<T> {
    kind: "album" | "artist";
    id: string | undefined;
    artist: string;
    albumTitle?: string;
    tracks: T[] | undefined;
    eligible: (track: T) => boolean;
}

function candidatesFor<T extends MatchTrack>({
    tracks,
    artist,
    albumTitle,
    eligible,
}: View<T>) {
    if (!tracks) return [];
    const candidates: ReturnType<typeof matchCandidate>[] = [];
    for (let i = 0; i < MAX_MATCH_TRACKS && i < tracks.length; i++) {
        const track = tracks[i];
        if (eligible(track))
            candidates.push(matchCandidate(track, i, artist, albumTitle));
    }
    return candidates;
}

function enrich<T extends MatchTrack>(
    tracks: T[] | undefined,
    data: Awaited<ReturnType<typeof loadTidalMatches>> | undefined,
) {
    if (!data || !tracks) return { enriched: tracks, matchCount: 0 };
    const matchCount = Object.keys(data.matches).length;
    if (!matchCount) return { enriched: tracks, matchCount };
    const enriched = tracks.slice();
    for (let i = 0; i < MAX_MATCH_TRACKS && i < tracks.length; i++) {
        const match = data.matches[i];
        if (!match) continue;
        const track = tracks[i];
        enriched[i] = {
            ...track,
            streamSource: "tidal",
            tidalTrackId: match.id,
            duration: positiveDuration(track.duration) ?? match.duration,
        };
    }
    return { enriched, matchCount };
}

/** Match only this listener's eligible tracks and cancel abandoned requests. */
export function useTidalMatches<T extends MatchTrack>(view: View<T>) {
    const { userId, available, isStatusResolved, checkedAt } = useTidalStatus();
    const { kind, id, artist, albumTitle, tracks, eligible } = view;
    const candidates = useMemo(
        () =>
            available && id
                ? candidatesFor({
                      kind,
                      id,
                      artist,
                      albumTitle,
                      tracks,
                      eligible,
                  })
                : [],
        [kind, id, artist, albumTitle, tracks, eligible, available],
    );
    const enabled = candidates.length > 0;
    const result = useQuery({
        queryKey: queryKeys.providerMatches("tidal", userId, {
            kind,
            id,
            checkedAt,
            candidates,
        }),
        queryFn: ({ signal }) =>
            loadTidalMatches(
                candidates,
                kind === "album" ? id : undefined,
                signal,
            ),
        enabled,
        staleTime: (query) =>
            query.state.data?.complete ? PROVIDER_STATUS_POSITIVE_TTL_MS : 0,
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
        retry: false,
    });
    const data = enabled ? result.data : undefined;
    const output = useMemo(() => enrich(tracks, data), [tracks, data]);
    return {
        ...output,
        isMatching: enabled && result.isFetching,
        isStatusResolved,
        tidalAvailable: available,
    };
}
