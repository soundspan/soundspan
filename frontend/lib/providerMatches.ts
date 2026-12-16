import { isTidalId, isVideoId } from "./providerIds";
import type { StreamingProvider } from "@/lib/providerStatus";
import { api } from "@/lib/api";
import {
    withRequestDeadline,
    type RequestLifetime,
} from "@/lib/api/requestLifetime";
import { frontendLogger } from "@/lib/logger";

// Both match-batch endpoints accept 1–50 positions per request.
const BATCH_SIZE = 50;
const MATCH_BUDGET_MS = 15_000;
const log = frontendLogger.child("ProviderMatches");

/** Match at most one library page of track metadata per view. */
export const MAX_MATCH_TRACKS = 10_000;

/** The album and artist views supply only the fields used for matching. */
export interface MatchTrack {
    id: string;
    title: string;
    streamSource?: string;
    source?: string;
    filePath?: string;
    album?: { id?: string; title?: string };
    tidalTrackId?: number;
    youtubeVideoId?: string;
    artist?: { name?: string };
    duration: number;
    isrc?: string;
}

/** Ignore unknown and invalid durations both when matching and when applying a hit. */
export function positiveDuration(value: number) {
    return Number.isFinite(value) && value > 0 ? value : undefined;
}

function searchText(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
}

/** Keep the track position distinct from the persisted mapping identifier. */
export function matchCandidate(
    track: MatchTrack,
    index: number,
    artist: string,
    albumTitle?: string,
) {
    const isrc = searchText(track.isrc);
    return {
        index,
        trackId: track.id,
        input: {
            title: searchText(track.title),
            artist: searchText(track.artist?.name) || searchText(artist),
            albumTitle: searchText(albumTitle) || undefined,
            duration: positiveDuration(track.duration),
            isrc: isrc.length >= 6 && isrc.length <= 20 ? isrc : undefined,
        },
    };
}
type Candidate = ReturnType<typeof matchCandidate>;

/** A provider lookup needs a normalized title and artist. Persisted mappings need only an id. */
export function isSearchableCandidate({ input }: Candidate) {
    return !!input.title && !!input.artist;
}

type Match =
    | { streamSource: "tidal"; tidalTrackId: number; duration: number }
    | { streamSource: "youtube"; youtubeVideoId: string; duration: number };
/** Validated hits keyed by the original position, including duplicate track IDs. */
export type ProviderMatches = Partial<Record<number, Match>>;
type Persisted = Record<StreamingProvider, Map<string, Match>>;

function tidalMatch(id: number, duration: number): Match | null {
    if (!isTidalId(id)) return null;
    return {
        streamSource: "tidal",
        tidalTrackId: id,
        duration: positiveDuration(duration) ?? 0,
    };
}

/** Only a playable TIDAL identifier takes priority over the fallback. */
export function hasTidalMatch(track: MatchTrack | undefined) {
    return track?.streamSource === "tidal" && isTidalId(track.tidalTrackId);
}

function hasYouTubeMatch(track: MatchTrack) {
    return track.streamSource === "youtube" && isVideoId(track.youtubeVideoId);
}

/** Clear invalid playback hints without mutating the original library entry. */
export function checkedTrack<T extends MatchTrack>(track: T): T {
    if (track.streamSource === "tidal" && !hasTidalMatch(track))
        return { ...track, streamSource: undefined, tidalTrackId: undefined };
    if (track.streamSource === "youtube" && !hasYouTubeMatch(track))
        return { ...track, streamSource: undefined, youtubeVideoId: undefined };
    return track;
}

function youtubeMatch(videoId: string, duration: number): Match | null {
    if (!isVideoId(videoId)) return null;
    return {
        streamSource: "youtube",
        youtubeVideoId: videoId,
        duration: positiveDuration(duration) ?? 0,
    };
}

/** Only submit real gaps. Federated recordings always use their owning peer. */
export function needsProviderMatch(
    track: MatchTrack,
    provider: StreamingProvider,
    view: "album" | "discovery" | "artist",
) {
    if (track.source === "federated" || track.streamSource === "peer")
        return false;
    if (hasTidalMatch(track)) return false;
    if (provider === "youtube" && hasYouTubeMatch(track)) return false;
    if (view === "discovery") return true;
    if (track.filePath) return false;
    return (
        view === "album" ||
        !track.album?.id ||
        !track.album.title ||
        track.album.title === "Unknown Album"
    );
}

/** Save the first usable row per provider in the server's preference order. */
export async function loadAlbumMappings(albumId: string, signal: AbortSignal) {
    const byId: Persisted = { tidal: new Map(), youtube: new Map() };
    try {
        const { mappings } = await api.getAlbumMappings(albumId, signal);
        signal.throwIfAborted();
        if (!Array.isArray(mappings)) throw new TypeError();
        for (const row of mappings.slice(0, MAX_MATCH_TRACKS)) {
            if (
                row?.stale !== false ||
                typeof row.trackId !== "string" ||
                !row.trackId
            )
                continue;
            const { trackId, trackTidal, trackYtMusic } = row;
            if (trackTidal && !byId.tidal.has(trackId)) {
                const match = tidalMatch(
                    trackTidal.tidalId,
                    trackTidal.duration,
                );
                if (match) byId.tidal.set(trackId, match);
            }
            if (trackYtMusic && !byId.youtube.has(trackId)) {
                const match = youtubeMatch(
                    trackYtMusic.videoId,
                    trackYtMusic.duration,
                );
                if (match) byId.youtube.set(trackId, match);
            }
        }
        return { byId, complete: true };
    } catch {
        signal.throwIfAborted();
        log.warn("Album mappings unavailable, trying providers");
        return { byId, complete: false };
    }
}

async function fetchPage(
    provider: StreamingProvider,
    page: Candidate[],
    signal: AbortSignal,
) {
    const inputs = page.map(({ input }) => input);
    if (provider === "tidal") {
        const { matches } = await api.matchTidalBatch(inputs, signal);
        if (!Array.isArray(matches) || matches.length !== page.length)
            throw new TypeError();
        return matches.map((value) =>
            value === null
                ? null
                : (tidalMatch(value?.id, value?.duration) ?? undefined),
        );
    }
    const { matches } = await api.matchYtMusicBatch(inputs, signal);
    if (!Array.isArray(matches) || matches.length !== page.length)
        throw new TypeError();
    return matches.map((value) =>
        value === null
            ? null
            : (youtubeMatch(value?.videoId, value?.duration) ?? undefined),
    );
}

async function fillBatches(
    provider: StreamingProvider,
    misses: Candidate[],
    output: ProviderMatches,
    lifetime: RequestLifetime,
) {
    for (
        let offset = 0;
        offset < MAX_MATCH_TRACKS && offset < misses.length;
        offset += BATCH_SIZE
    ) {
        lifetime.check();
        const page = misses.slice(offset, offset + BATCH_SIZE);
        const matches = await fetchPage(provider, page, lifetime.signal);
        lifetime.signal.throwIfAborted();
        let malformed = false;
        page.forEach((candidate, index) => {
            const match = matches[index];
            if (match) output[candidate.index] = match;
            else if (match === undefined) malformed = true;
        });
        if (malformed) throw new TypeError("Malformed provider match");
    }
}

/** Retain valid hits after a partial failure. The next visit can retry incomplete work. */
export async function loadProviderMatches(
    provider: StreamingProvider,
    candidates: Candidate[],
    persisted: Persisted | undefined,
    signal: AbortSignal,
) {
    const matches: ProviderMatches = {};
    signal.throwIfAborted();
    const misses = candidates.filter((candidate) => {
        const { trackId, index } = candidate;
        const match = persisted?.[provider].get(trackId);
        if (!match) return isSearchableCandidate(candidate);
        matches[index] = match;
        return false;
    });
    try {
        if (misses.length)
            await withRequestDeadline(MATCH_BUDGET_MS, signal, (lifetime) =>
                fillBatches(provider, misses, matches, lifetime),
            );
        return { matches, complete: true };
    } catch {
        signal.throwIfAborted();
        log.warn("Provider match batch incomplete", { provider });
        return { matches, complete: false };
    }
}
