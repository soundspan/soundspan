import { api } from "@/lib/api";
import {
    withRequestDeadline,
    type RequestLifetime,
} from "@/lib/api/requestLifetime";
import { frontendLogger } from "@/lib/logger";

// Keep the existing mapping read and one JSON request budget for matching.
// Each POST obeys the batch schema in routes/tidalStreaming.ts.
const BATCH_SIZE = 50;
const MATCH_BUDGET_MS = 15_000;
const log = frontendLogger.child("TidalMatches");

/** Match at most one library page of track metadata per view. */
export const MAX_MATCH_TRACKS = 10_000;

/** The album and artist views supply only the fields used for matching. */
export interface MatchTrack {
    id: string;
    title: string;
    artist?: { name?: string };
    duration: number;
    isrc?: string;
}

/** Ignore unknown and invalid durations both when matching and when applying a hit. */
export function positiveDuration(value: number) {
    return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Keep the track position distinct from the persisted mapping identifier. */
export function matchCandidate(
    track: MatchTrack,
    index: number,
    artist: string,
    albumTitle?: string,
) {
    const isrc = typeof track.isrc === "string" ? track.isrc.trim() : "";
    return {
        index,
        trackId: track.id,
        input: {
            title: track.title,
            artist: track.artist?.name || artist,
            albumTitle,
            duration: positiveDuration(track.duration),
            isrc: isrc.length >= 6 && isrc.length <= 20 ? isrc : undefined,
        },
    };
}
type Candidate = ReturnType<typeof matchCandidate>;
interface Match {
    id: number;
    duration: number;
}
type Matches = Record<number, Match>;

function validMatch(id: number, duration: number): Match | null {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return {
        id,
        duration: positiveDuration(duration) ?? 0,
    };
}

async function findPersisted(albumId: string, signal: AbortSignal) {
    const byId = new Map<string, Match>();
    try {
        const { mappings } = await api.getAlbumMappings(albumId, signal);
        signal.throwIfAborted();
        if (!Array.isArray(mappings)) throw new TypeError();
        for (const mapping of mappings.slice(0, MAX_MATCH_TRACKS)) {
            if (
                !mapping?.trackTidal ||
                mapping.stale !== false ||
                typeof mapping.trackId !== "string"
            )
                continue;
            const { tidalId, duration } = mapping.trackTidal;
            const match = validMatch(tidalId, duration);
            // Rows are ordered by preference. A lower-ranked row can still win for YouTube.
            if (match && !byId.has(mapping.trackId))
                byId.set(mapping.trackId, match);
        }
    } catch {
        signal.throwIfAborted();
        log.warn("Album mappings unavailable, trying TIDAL");
    }
    return byId;
}

function collectMisses(
    candidates: Candidate[],
    persisted: Map<string, Match>,
    matches: Matches,
) {
    return candidates.filter((candidate) => {
        const match = persisted.get(candidate.trackId);
        if (!match) return true;
        matches[candidate.index] = match;
        return false;
    });
}

async function fillBatches(
    misses: Candidate[],
    output: Matches,
    lifetime: RequestLifetime,
) {
    for (
        let offset = 0;
        offset < MAX_MATCH_TRACKS && offset < misses.length;
        offset += BATCH_SIZE
    ) {
        lifetime.check();
        const page = misses.slice(offset, offset + BATCH_SIZE);
        const { matches } = await api.matchTidalBatch(
            page.map((candidate) => candidate.input),
            lifetime.signal,
        );
        lifetime.signal.throwIfAborted();
        if (!Array.isArray(matches) || matches.length !== page.length)
            throw new TypeError();
        let malformed = false;
        page.forEach((candidate, index) => {
            const value = matches[index];
            if (value === null) return;
            const match = validMatch(value?.id, value?.duration);
            if (match) output[candidate.index] = match;
            else malformed = true;
        });
        if (malformed) throw new TypeError("Malformed TIDAL match");
    }
}

/** Retain validated hits if a later page fails. Retry incomplete work on the next visit. */
export async function loadTidalMatches(
    candidates: Candidate[],
    albumId: string | undefined,
    signal: AbortSignal,
) {
    const matches: Matches = {};
    const persisted = albumId
        ? await findPersisted(albumId, signal)
        : new Map<string, Match>();
    signal.throwIfAborted();
    const misses = collectMisses(candidates, persisted, matches);
    try {
        if (misses.length)
            await withRequestDeadline(MATCH_BUDGET_MS, signal, (lifetime) =>
                fillBatches(misses, matches, lifetime),
            );
        return { matches, complete: true };
    } catch {
        signal.throwIfAborted();
        log.warn("TIDAL match batch incomplete");
        return { matches, complete: false };
    }
}
