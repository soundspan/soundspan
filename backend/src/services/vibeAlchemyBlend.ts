import { blendEmbeddings } from "../utils/embedding";

/**
 * vibeAlchemyBlend — pure vector math for alchemy seeds with a direction.
 *
 * The query starts at the centroid of the "more" seeds. The centroid of the
 * "less" seeds is subtracted from it, scaled by a strength that grows with
 * their share of the total weight.
 */

/** Directions an alchemy seed can take. */
export const ALCHEMY_DIRECTIONS = ["more", "less"] as const;
/** Whether a seed attracts results or repels them. */
export type AlchemyDirection = (typeof ALCHEMY_DIRECTIONS)[number];

/**
 * Upper bound of the subtraction strength. It stays below 1 so that two unit
 * centroids can never cancel: the steered vector keeps a norm of at least
 * `1 - MAX_STEER`.
 */
export const MAX_STEER = 0.7;

/**
 * Smallest usable centroid norm. Seeds are close to unit norm and stored as
 * float32, so opposite seeds leave a residue near 1e-7 that has no meaningful
 * direction. Real mixtures stay well above this value.
 */
export const MIN_CENTROID_NORM = 1e-3;

/** Largest weight a directional seed can have. */
export const MAX_SEED_WEIGHT = 100;

/** One ingredient: its embedding, its influence and its direction. */
export interface AlchemySeed {
    embedding: number[];
    /** From 0 to MAX_SEED_WEIGHT; the request parser enforces it. */
    weight: number;
    direction: AlchemyDirection;
}

/** Why a set of seeds has no usable query vector. */
export type AlchemyBlendFailure =
    "invalid_seeds" | "more_cancels" | "less_cancels";

/** A finite query vector, or the reason there is none. */
export type AlchemyBlendResult =
    { ok: true; vector: number[] } | { ok: false; reason: AlchemyBlendFailure };

function sumWeights(seeds: readonly AlchemySeed[]): number {
    return seeds.reduce((sum, seed) => sum + seed.weight, 0);
}

function areCombinable(seeds: readonly AlchemySeed[]): boolean {
    const dimension = seeds[0]?.embedding.length ?? 0;
    return (
        dimension > 0 &&
        seeds.every(
            ({ embedding }) =>
                embedding.length === dimension &&
                embedding.every(Number.isFinite),
        )
    );
}

function centroidOf(seeds: readonly AlchemySeed[]): number[] {
    return blendEmbeddings(
        seeds.map((seed) => seed.embedding),
        seeds.map((seed) => seed.weight),
    );
}

function normalize(vector: readonly number[]): number[] {
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
}

function cancels(centroid: readonly number[]): boolean {
    return Math.hypot(...centroid) < MIN_CENTROID_NORM;
}

function steerAway(
    more: readonly number[],
    less: readonly number[],
    strength: number,
): number[] {
    const repelled = normalize(less);
    return normalize(
        normalize(more).map((value, i) => value - strength * repelled[i]),
    );
}

/**
 * Combine directional seeds into one query vector. Seeds with zero weight have
 * no effect. Without an effective "less" seed the result is the plain weighted
 * mean of the "more" seeds, the same vector a positive-only blend produces.
 */
export function blendAlchemySeeds(
    seeds: readonly AlchemySeed[],
): AlchemyBlendResult {
    if (!areCombinable(seeds)) return { ok: false, reason: "invalid_seeds" };
    const effective = seeds.filter((seed) => seed.weight > 0);
    const moreSeeds = effective.filter((seed) => seed.direction === "more");
    const lessSeeds = effective.filter((seed) => seed.direction === "less");
    if (moreSeeds.length === 0) return { ok: false, reason: "invalid_seeds" };

    const more = centroidOf(moreSeeds);
    if (cancels(more)) return { ok: false, reason: "more_cancels" };
    if (lessSeeds.length === 0) return { ok: true, vector: more };

    const less = centroidOf(lessSeeds);
    if (cancels(less)) return { ok: false, reason: "less_cancels" };
    const lessWeight = sumWeights(lessSeeds);
    // Take the ratio first: scaling a subnormal weight would round it away.
    const lessShare = lessWeight / (sumWeights(moreSeeds) + lessWeight);
    return { ok: true, vector: steerAway(more, less, MAX_STEER * lessShare) };
}
