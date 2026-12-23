import { z } from "zod";
import {
    ALCHEMY_DIRECTIONS,
    MAX_SEED_WEIGHT,
    type AlchemyDirection,
} from "../services/vibeAlchemyBlend";

/**
 * vibeAlchemyRequest — pure request validation for `POST /api/vibe/alchemy`.
 *
 * The endpoint has two contracts. A body without `directions` keeps the
 * permissive positive-only contract: negative weights count as zero, an
 * unusable weights array means equal weights and duplicate ids are allowed. A
 * body with `directions` is strict, and every violation has its own message.
 */

const MIN_ALCHEMY_TRACKS = 2;
const MAX_ALCHEMY_TRACKS = 10;
const DEFAULT_ALCHEMY_LIMIT = 20;
const MAX_ALCHEMY_LIMIT = 100;

/** A permissive request. The ids are untrusted until an embedding matches. */
export interface PositiveAlchemyRequest {
    trackIds: unknown[];
    weights: number[];
    directions: null;
    limit: number;
}

/** A strict request with one validated direction per track. */
export interface DirectionalAlchemyRequest {
    trackIds: string[];
    weights: number[];
    directions: AlchemyDirection[];
    limit: number;
}

/** A validated request under either contract. */
export type AlchemyRequest = PositiveAlchemyRequest | DirectionalAlchemyRequest;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const trackIdsSchema = z.array(z.string().min(1));
const directionsSchema = z.array(z.enum(ALCHEMY_DIRECTIONS));
const weightsSchema = z.array(z.number().min(0).max(MAX_SEED_WEIGHT));

function reject(error: string): { ok: false; error: string } {
    return { ok: false, error };
}

/** A JSON object such as `{"toString": null}` throws when it is converted. */
function canConvert(
    value: unknown,
    convert: (value: unknown) => unknown,
): boolean {
    try {
        convert(value);
        return true;
    } catch {
        return false;
    }
}

/** Bound the result count. Zero and values without a number mean the default. */
function resolveLimit(requested: unknown): number {
    if (!canConvert(requested, Number)) return DEFAULT_ALCHEMY_LIMIT;
    const limit = Number(requested || DEFAULT_ALCHEMY_LIMIT);
    if (Number.isNaN(limit)) return DEFAULT_ALCHEMY_LIMIT;
    return Math.trunc(Math.min(Math.max(1, limit), MAX_ALCHEMY_LIMIT));
}

function parsePermissiveWeights(raw: unknown, count: number): Parsed<number[]> {
    if (!Array.isArray(raw) || raw.length !== count) {
        return { ok: true, value: Array<number>(count).fill(1) };
    }
    if (!raw.every((weight) => canConvert(weight, Number))) {
        return reject(
            "weights must contain values that can be read as numbers",
        );
    }
    return { ok: true, value: raw.map((weight) => Math.max(0, weight)) };
}

function parsePositiveRequest(
    trackIds: unknown[],
    rawWeights: unknown,
    limit: number,
): Parsed<PositiveAlchemyRequest> {
    if (!trackIds.every((trackId) => canConvert(trackId, String))) {
        return reject("trackIds must contain values that can be read as text");
    }
    const weights = parsePermissiveWeights(rawWeights, trackIds.length);
    if (!weights.ok) return weights;
    return {
        ok: true,
        value: { trackIds, weights: weights.value, directions: null, limit },
    };
}

/** Name the duplicate rule that the ids break, or return null. */
function findDuplicateError(
    trackIds: readonly string[],
    directions: readonly AlchemyDirection[],
): string | null {
    const seen = new Map<string, AlchemyDirection>();
    for (const [index, trackId] of trackIds.entries()) {
        const earlier = seen.get(trackId);
        if (earlier === directions[index]) {
            return "Each track can appear only once";
        }
        if (earlier) return 'A track cannot be both "more" and "less"';
        seen.set(trackId, directions[index]);
    }
    return null;
}

function parseDirections(
    raw: unknown,
    count: number,
): Parsed<AlchemyDirection[]> {
    if (!Array.isArray(raw)) return reject("directions must be an array");
    if (raw.length !== count) {
        return reject("directions must have one entry for each track ID");
    }
    const directions = directionsSchema.safeParse(raw);
    return directions.success
        ? { ok: true, value: directions.data }
        : reject('directions must contain only "more" or "less"');
}

function parseStrictWeights(raw: unknown, count: number): Parsed<number[]> {
    if (raw === undefined) {
        return { ok: true, value: Array<number>(count).fill(1) };
    }
    if (!Array.isArray(raw) || raw.length !== count) {
        return reject(
            "weights must be an array with one entry for each track ID",
        );
    }
    const weights = weightsSchema.safeParse(raw);
    return weights.success
        ? { ok: true, value: weights.data }
        : reject(
              `weights must contain only numbers from 0 to ${MAX_SEED_WEIGHT}`,
          );
}

function parseDirectionalRequest(
    rawTrackIds: unknown[],
    rawDirections: unknown,
    rawWeights: unknown,
    limit: number,
): Parsed<DirectionalAlchemyRequest> {
    const trackIds = trackIdsSchema.safeParse(rawTrackIds);
    if (!trackIds.success) {
        return reject("trackIds must contain non-empty strings");
    }
    const count = trackIds.data.length;
    const directions = parseDirections(rawDirections, count);
    if (!directions.ok) return directions;
    const duplicate = findDuplicateError(trackIds.data, directions.value);
    if (duplicate) return reject(duplicate);
    const weights = parseStrictWeights(rawWeights, count);
    if (!weights.ok) return weights;
    const hasEffectiveMore = directions.value.some(
        (direction, index) => direction === "more" && weights.value[index] > 0,
    );
    if (!hasEffectiveMore) {
        return reject('At least one "more" track needs a weight above 0');
    }
    return {
        ok: true,
        value: {
            trackIds: trackIds.data,
            directions: directions.value,
            weights: weights.value,
            limit,
        },
    };
}

/** Validate an untrusted alchemy body. Every rejection is a 400. */
export function parseAlchemyRequest(body: unknown): Parsed<AlchemyRequest> {
    const { trackIds, weights, directions, limit } = body as Record<
        string,
        unknown
    >;
    if (!Array.isArray(trackIds) || trackIds.length < MIN_ALCHEMY_TRACKS) {
        return reject("At least 2 track IDs are required for alchemy");
    }
    if (trackIds.length > MAX_ALCHEMY_TRACKS) {
        return reject("Maximum 10 ingredient tracks allowed");
    }
    const resolvedLimit = resolveLimit(limit);
    return directions === undefined
        ? parsePositiveRequest(trackIds, weights, resolvedLimit)
        : parseDirectionalRequest(trackIds, directions, weights, resolvedLimit);
}
