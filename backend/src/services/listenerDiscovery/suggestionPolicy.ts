/**
 * Pure rules for artist suggestions: scoring similar artists, resting artists
 * that were shown lately, and drawing the shelf of one day.
 */
import { isRealArtistMbid } from "../../utils/musicIds";
import { createSeededRng, getSeededRandom } from "../artistSlotAllocation";
import {
    artistKey,
    type SeedOrigin,
    type TasteProfile,
    type TasteSeed,
} from "../listenerTaste/tasteProfilePolicy";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Seed weight is damped, so one favorite cannot fill the shelf. */
const SEED_WEIGHT_EXPONENT = 0.5;
/** Best candidates that take part in the daily draw. */
const DRAW_POOL_SIZE = 150;

/** Days after which a shown artist competes normally again. */
export const REST_DAYS = 21;
/** Share of its score that an artist keeps right after it was shown. */
const RESTED_SHARE = 0.05;

/** One similar artist stored with a library artist. */
export interface SimilarArtistEntry {
    name: string;
    mbid: string | null;
    match: number;
}

/** A seed and the similar artists stored for it. */
export interface SeedNeighbors {
    seed: TasteSeed;
    similar: SimilarArtistEntry[];
}

/** One artist that could be suggested. */
export interface SuggestionCandidate {
    key: string;
    name: string;
    mbid: string | null;
    score: number;
    reason: SeedOrigin;
    reasonArtist: string;
}

/** Midnight UTC of the day that contains `now`. */
export function suggestionDay(now: Date): Date {
    return new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
}

function toSimilarEntry(value: unknown): SimilarArtistEntry | null {
    if (!value || typeof value !== "object") return null;
    const { name, mbid, match } = value as Record<string, unknown>;
    if (typeof name !== "string" || typeof match !== "number") return null;
    if (!name.trim() || !Number.isFinite(match) || match <= 0) return null;
    const realMbid = typeof mbid === "string" && isRealArtistMbid(mbid);
    return { name: name.trim(), mbid: realMbid ? mbid : null, match };
}

/** Read the stored similar artists. Malformed entries are dropped. */
export function parseSimilarArtists(value: unknown): SimilarArtistEntry[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) => toSimilarEntry(entry) ?? []);
}

/** Keep the best spelling of artists that share a MusicBrainz id. */
function dropAliases(ranked: SuggestionCandidate[]): SuggestionCandidate[] {
    const seen = new Set<string>();
    return ranked.filter(({ mbid }) => {
        if (!mbid) return true;
        if (seen.has(mbid)) return false;
        seen.add(mbid);
        return true;
    });
}

/**
 * Score every similar artist that the listener does not know yet. An artist
 * near several seeds gains from each. The strongest seed names the reason.
 */
export function scoreCandidates(
    neighbors: readonly SeedNeighbors[],
    { knownKeys }: Pick<TasteProfile, "knownKeys">,
): SuggestionCandidate[] {
    const candidates = new Map<
        string,
        SuggestionCandidate & { strongest: number }
    >();
    for (const { seed, similar } of neighbors) {
        const seedWeight = Math.pow(seed.weight, SEED_WEIGHT_EXPONENT);
        for (const { name, mbid, match } of similar) {
            const key = artistKey(name);
            if (!key || knownKeys.has(key)) continue;
            const gain = match * seedWeight;
            const known = candidates.get(key);
            const leads = !known || gain > known.strongest;
            candidates.set(key, {
                key,
                name: known?.name ?? name,
                mbid: known?.mbid ?? mbid,
                score: (known?.score ?? 0) + gain,
                strongest: leads ? gain : known.strongest,
                reason: leads ? seed.origin : known.reason,
                reasonArtist: leads ? seed.name : known.reasonArtist,
            });
        }
    }
    const ranked = [...candidates.values()]
        .map(({ strongest: _strongest, ...candidate }) => candidate)
        .sort(
            (left, right) =>
                right.score - left.score || left.key.localeCompare(right.key),
        );
    return dropAliases(ranked);
}

/** Share of its score that an artist keeps, from the day it was last shown. */
export function restShare(shownOn: Date | undefined, day: Date): number {
    if (!shownOn) return 1;
    const days = (day.getTime() - shownOn.getTime()) / DAY_MS;
    if (days >= REST_DAYS) return 1;
    return RESTED_SHARE + (1 - RESTED_SHARE) * (Math.max(0, days) / REST_DAYS);
}

/** Inputs of {@link drawShelf}. */
export interface ShelfDraw {
    /** Candidates, best first. */
    candidates: readonly SuggestionCandidate[];
    /** Day each artist was last shown to this listener. */
    shownOn: ReadonlyMap<string, Date>;
    userId: string;
    day: Date;
    size: number;
}

/**
 * Draw one day's shelf. Better matches are drawn more often, but the order
 * changes every day. The same listener, day and inputs give the same shelf.
 */
export function drawShelf(draw: ShelfDraw): SuggestionCandidate[] {
    const { candidates, shownOn, userId, day, size } = draw;
    const rng = createSeededRng(
        getSeededRandom(`suggestions-${userId}-${day.toISOString()}`),
    );
    return candidates
        .map((candidate) => ({
            candidate,
            weight:
                candidate.score * restShare(shownOn.get(candidate.key), day),
        }))
        .sort((left, right) => right.weight - left.weight)
        .slice(0, DRAW_POOL_SIZE)
        .map(({ candidate, weight }) => ({
            candidate,
            // Weighted sampling without replacement (Efraimidis-Spirakis).
            order: Math.log(rng() || Number.MIN_VALUE) / weight,
        }))
        .sort((left, right) => right.order - left.order)
        .slice(0, size)
        .map(({ candidate }) => candidate);
}
