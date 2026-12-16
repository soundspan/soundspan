import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
    Album,
    AlbumSource,
    Track as AlbumTrack,
} from "@/features/album/types";
import type { Artist, Track as ArtistTrack } from "@/features/artist/types";
import {
    PROVIDER_STATUS_POSITIVE_TTL_MS,
    type StreamingProvider,
} from "@/lib/providerStatus";
import { queryKeys } from "@/lib/queryKeys";
import {
    checkedTrack,
    hasTidalMatch,
    loadAlbumMappings,
    loadProviderMatches,
    matchCandidate,
    MAX_MATCH_TRACKS,
    needsProviderMatch,
    positiveDuration,
    type MatchTrack,
} from "@/lib/providerMatches";
import { useProviderStatus } from "./useProviderStatus";

interface View<T> {
    kind: "album" | "artist";
    id: string | undefined;
    artist: string;
    albumTitle?: string;
    tracks: T[] | undefined;
    discovery?: boolean;
    preferTidalMappings?: boolean;
}
type Candidate = ReturnType<typeof matchCandidate>;
type Results = Awaited<ReturnType<typeof loadProviderMatches>>;

function candidatesFor<T extends MatchTrack>(
    tracks: T[] | undefined,
    artist: string,
    albumTitle: string | undefined,
    provider: StreamingProvider,
    view: "album" | "discovery" | "artist",
) {
    const candidates: Candidate[] = [];
    if (!tracks) return candidates;
    for (
        let index = 0;
        index < MAX_MATCH_TRACKS && index < tracks.length;
        index++
    ) {
        const track = tracks[index];
        if (needsProviderMatch(track, provider, view))
            candidates.push(matchCandidate(track, index, artist, albumTitle));
    }
    return candidates;
}

function enrich<T extends MatchTrack>(
    tracks: T[] | undefined,
    results: Results | undefined,
    provider: StreamingProvider,
) {
    if (!tracks) return { enriched: tracks, matchCount: 0 };
    let enriched: T[] | undefined;
    let matchCount = 0;
    for (let i = 0; i < MAX_MATCH_TRACKS && i < tracks.length; i++) {
        const match = results?.matches[i];
        const track = checkedTrack(tracks[i]);
        if (!match || (provider === "youtube" && hasTidalMatch(track))) {
            if (track !== tracks[i]) {
                enriched ??= tracks.slice();
                enriched[i] = track;
            }
            continue;
        }
        enriched ??= tracks.slice();
        enriched[i] = {
            ...track,
            ...match,
            duration: positiveDuration(track.duration) ?? match.duration,
        };
        matchCount++;
    }
    return { enriched: enriched ?? tracks, matchCount };
}

function useAlbumMappings(
    userId: string,
    albumId: string | undefined,
    tracks: MatchTrack[] | undefined,
) {
    const metadata = useMemo(
        () =>
            albumId
                ? tracks
                      ?.slice(0, MAX_MATCH_TRACKS)
                      .map((track) => [
                          track.id,
                          track.title,
                          track.artist?.name,
                          track.isrc,
                          track.duration,
                      ])
                : undefined,
        [albumId, tracks],
    );
    return useQuery({
        queryKey: queryKeys.albumMappings(userId, albumId, metadata),
        queryFn: ({ signal }) => {
            if (!albumId) throw new Error("Missing album for mapping request");
            return loadAlbumMappings(albumId, signal);
        },
        enabled: !!albumId,
        staleTime: (query) =>
            query.state.data?.complete ? PROVIDER_STATUS_POSITIVE_TTL_MS : 0,
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
        retry: false,
    });
}

function useMatches(
    provider: StreamingProvider,
    userId: string,
    request: {
        kind: View<MatchTrack>["kind"] | "discover";
        id: string | undefined;
        checkedAt: number;
        candidates: Candidate[];
    },
    mappings?: ReturnType<typeof useAlbumMappings>,
) {
    const enabled = request.candidates.length > 0 && !mappings?.isFetching;
    const result = useQuery({
        queryKey: queryKeys.providerMatches(
            provider,
            userId,
            enabled
                ? { ...request, mappedAt: mappings?.dataUpdatedAt }
                : undefined,
        ),
        queryFn: ({ signal }) =>
            loadProviderMatches(
                provider,
                request.candidates,
                mappings?.data?.byId,
                signal,
            ),
        enabled,
        staleTime: (query) =>
            query.state.data?.complete ? PROVIDER_STATUS_POSITIVE_TTL_MS : 0,
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
        retry: false,
    });
    return {
        data: enabled ? result.data : undefined,
        isMatching:
            request.candidates.length > 0 &&
            (mappings?.isFetching || result.isFetching),
    };
}

/** Match Discover gaps without an album lookup or a status request for local lists. */
export function useDiscoverMatches(
    provider: StreamingProvider,
    {
        candidates,
        recheckKey,
    }: { candidates: Candidate[]; recheckKey?: string },
) {
    const enabled = candidates.length > 0;
    const { userId, available, checkedAt, isStatusResolved } =
        useProviderStatus(provider, { enabled, recheckKey });
    const result = useMatches(provider, userId, {
        kind: "discover",
        id: undefined,
        checkedAt,
        candidates: available ? candidates : [],
    });
    return {
        matches: result.data?.matches,
        isMatching: enabled && (!isStatusResolved || result.isMatching),
    };
}

/** Match the original positions once. Overlay TIDAL hits without restarting a partial fallback. */
function useProviderMatches<T extends MatchTrack>(
    provider: StreamingProvider,
    view: View<T>,
    preferred?: T[],
) {
    const { userId, available, isStatusResolved, checkedAt } =
        useProviderStatus(provider);
    const { kind, id, tracks, discovery, artist, albumTitle } = view;
    const candidates = useMemo(
        () =>
            available && id
                ? candidatesFor(
                      tracks,
                      artist,
                      albumTitle,
                      provider,
                      discovery ? "discovery" : kind,
                  )
                : [],
        [available, id, tracks, artist, albumTitle, provider, discovery, kind],
    );
    const needed =
        !preferred ||
        candidates.some(({ index }) => !hasTidalMatch(preferred[index]));
    const mappings = useAlbumMappings(
        userId,
        kind === "album" && needed && candidates.length ? id : undefined,
        tracks,
    );
    const primary = view.preferTidalMappings
        ? mappings.data?.byId.tidal
        : undefined;
    const pending = useMemo(() => {
        if (!needed) return [];
        if (!primary?.size) return candidates;
        return candidates.filter(({ trackId }) => !primary.has(trackId));
    }, [needed, primary, candidates]);
    const { data, isMatching } = useMatches(
        provider,
        userId,
        { kind, id, checkedAt, candidates: pending },
        mappings,
    );
    const output = useMemo(
        () => enrich(preferred ?? tracks, data, provider),
        [preferred, tracks, data, provider],
    );
    return { ...output, isMatching, isStatusResolved, available };
}

/** Share album candidates and persisted metadata across both provider passes. */
export function useAlbumMatches(
    provider: StreamingProvider,
    album: Album | null | undefined,
    source: AlbumSource | null | undefined,
    preferred?: { tidalAvailable: boolean; enrichedTracks?: AlbumTrack[] },
) {
    return useProviderMatches(
        provider,
        {
            kind: "album",
            id: album?.id,
            artist: album?.artist?.name || "",
            albumTitle: album?.title,
            tracks: album?.tracks,
            discovery: source === "discovery",
            preferTidalMappings: preferred?.tidalAvailable,
        },
        preferred?.enrichedTracks,
    );
}

/** Match artist top tracks by library id or discovery MBID. */
export function useTopTrackMatches(
    provider: StreamingProvider,
    artist: Artist | null | undefined,
    preferred?: ArtistTrack[],
) {
    return useProviderMatches(
        provider,
        {
            kind: "artist",
            id: artist?.id || artist?.mbid,
            artist: artist?.name || "",
            tracks: artist?.topTracks,
        },
        preferred,
    );
}
