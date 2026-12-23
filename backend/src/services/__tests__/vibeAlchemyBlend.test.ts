import { blendEmbeddings } from "../../utils/embedding";
import {
    blendAlchemySeeds,
    MAX_STEER,
    type AlchemyDirection,
    type AlchemySeed,
} from "../vibeAlchemyBlend";

function seed(
    embedding: number[],
    direction: AlchemyDirection = "more",
    weight = 1,
): AlchemySeed {
    return { embedding, direction, weight };
}

function blend(seeds: AlchemySeed[]): number[] {
    const result = blendAlchemySeeds(seeds);
    if (!result.ok) throw new Error(`blend failed: ${result.reason}`);
    return result.vector;
}

function cosine(a: readonly number[], b: readonly number[]): number {
    const dot = a.reduce((sum, value, i) => sum + value * b[i], 0);
    return dot / (Math.hypot(...a) * Math.hypot(...b));
}

/**
 * Fixed library around one seed to follow and one sound to avoid.
 * Axis 0 is the wanted atmosphere, axis 1 the unwanted sound.
 */
const FOLLOW = [0.8, 0.6, 0, 0];
const AVOID = [0.1, 0.99, 0, 0];
const LIBRARY: Record<string, number[]> = {
    "near-negative-1": [0.7, 0.71, 0.05, 0],
    "near-negative-2": [0.7, 0.7, 0, 0.1],
    "near-negative-3": [0.66, 0.74, 0, 0],
    "near-negative-4": [0.75, 0.65, 0.05, 0.05],
    "useful-match": [0.9, 0.15, 0.3, 0.1],
    "off-topic": [0.35, 0, 0.1, 0.93],
};

function nearestTo(query: readonly number[]): string[] {
    return Object.keys(LIBRARY).sort(
        (a, b) => cosine(query, LIBRARY[b]) - cosine(query, LIBRARY[a]),
    );
}

function steeredRanking(lessWeight: number): string[] {
    return nearestTo(blend([seed(FOLLOW), seed(AVOID, "less", lessWeight)]));
}

/** The alternative design: fetch a pool near FOLLOW, sort it away from AVOID. */
function rerankedPool(poolSize: number): string[] {
    return nearestTo(FOLLOW)
        .slice(0, poolSize)
        .sort((a, b) => cosine(AVOID, LIBRARY[a]) - cosine(AVOID, LIBRARY[b]));
}

describe("blendAlchemySeeds steering", () => {
    it("demotes near-negative tracks and keeps the useful match as the less weight rises", () => {
        const similarities = [0, 0.5, 1, 2].map((weight) => {
            const query = blend([seed(FOLLOW), seed(AVOID, "less", weight)]);
            return {
                nearNegative: cosine(query, LIBRARY["near-negative-1"]),
                useful: cosine(query, LIBRARY["useful-match"]),
            };
        });

        for (let i = 1; i < similarities.length; i++) {
            const [before, after] = [similarities[i - 1], similarities[i]];
            expect(after.nearNegative).toBeLessThan(before.nearNegative);
            expect(after.useful).toBeGreaterThan(before.useful);
        }
        expect(steeredRanking(0).indexOf("useful-match")).toBe(4);
        expect(steeredRanking(1)[0]).toBe("useful-match");
        expect(steeredRanking(2)[0]).toBe("useful-match");
    });

    /*
     * Why the query is steered instead of reranked. On this library a rerank
     * by distance from the "less" centroid depends on the size of the pool it
     * reorders. A pool of four holds only near-negative tracks. A pool of six
     * ranks the off-topic track first, because distance from AVOID says
     * nothing about closeness to FOLLOW. Steering ranks the useful match first
     * (cosine 0.934, best near-negative 0.920) and the off-topic track last.
     */
    it("beats reranking a fixed pool by distance from the less centroid", () => {
        expect(rerankedPool(4)).not.toContain("useful-match");
        expect(rerankedPool(6)[0]).toBe("off-topic");

        const steered = steeredRanking(1);
        expect(steered[0]).toBe("useful-match");
        expect(steered[steered.length - 1]).toBe("off-topic");
    });

    it("returns a unit vector steered by the less share of the total weight", () => {
        const vector = blend([
            seed([1, 0], "more", 3),
            seed([0, 1], "less", 1),
        ]);

        expect(Math.hypot(...vector)).toBeCloseTo(1, 12);
        expect(vector[1] / vector[0]).toBeCloseTo(-MAX_STEER / 4, 12);
    });

    it.each([Number.MIN_VALUE, 1e-300, 1e300])(
        "depends on weight ratios, not on their scale (%p)",
        (scale) => {
            const seedsAt = (factor: number) => [
                seed([1, 0, 0], "more", factor),
                seed([0, 1, 0], "more", 3 * factor),
                seed([0, 0.6, 0.8], "less", 2 * factor),
                seed([0, 0, 1], "less", factor),
            ];
            const expected = blend(seedsAt(1));

            blend(seedsAt(scale)).forEach((value, i) =>
                expect(value).toBeCloseTo(expected[i], 12),
            );
        },
    );

    it("keeps the full strength for equal weights at the smallest scale", () => {
        const vector = blend([
            seed([1, 0], "more", Number.MIN_VALUE),
            seed([0, 1], "less", Number.MIN_VALUE),
        ]);

        expect(vector[1] / vector[0]).toBeCloseTo(-MAX_STEER / 2, 12);
    });

    it("still points toward a more seed that the less seed duplicates", () => {
        const vector = blend([
            seed([1, 0], "more", 1e-6),
            seed([1, 0], "less", 1e6),
        ]);

        expect(vector[0]).toBeCloseTo(1, 12);
        expect(vector[1]).toBeCloseTo(0, 12);
    });
});

describe("blendAlchemySeeds without an effective less seed", () => {
    const more = [seed([1, 0, 0], "more", 0.7), seed([0, 1, 0], "more", 1.9)];
    const positiveOnly = blendEmbeddings(
        more.map((item) => item.embedding),
        more.map((item) => item.weight),
    );

    it("restores the positive-only vector exactly", () => {
        expect(blend(more)).toEqual(positiveOnly);
    });

    it("ignores less seeds that have zero weight", () => {
        expect(blend([...more, seed([0, 0, 1], "less", 0)])).toEqual(
            positiveOnly,
        );
    });
});

describe("blendAlchemySeeds failures", () => {
    it.each([
        [
            "more seeds that cancel",
            [seed([1, 0]), seed([-1, 1e-7]), seed([0, 1], "less")],
            "more_cancels",
        ],
        [
            "more seeds that cancel without a less seed",
            [seed([1, 0]), seed([-1, 0])],
            "more_cancels",
        ],
        [
            "less seeds that cancel",
            [seed([1, 0]), seed([0, 1], "less"), seed([0, -1], "less")],
            "less_cancels",
        ],
        [
            "a non-finite value",
            [seed([1, 0]), seed([Number.NaN, 1], "less")],
            "invalid_seeds",
        ],
        [
            "vectors of different lengths",
            [seed([1, 0]), seed([0, 1, 0], "less")],
            "invalid_seeds",
        ],
        [
            "a weight that is not finite",
            [seed([1, 0], "more", Number.POSITIVE_INFINITY), seed([0, 1])],
            "invalid_seeds",
        ],
        [
            "a negative weight",
            [seed([1, 0]), seed([0, 1], "less", -1)],
            "invalid_seeds",
        ],
        [
            "no effective more seed",
            [seed([1, 0], "more", 0), seed([0, 1], "less")],
            "invalid_seeds",
        ],
        ["no seeds", [], "invalid_seeds"],
    ])("rejects %s", (_name, seeds, reason) => {
        expect(blendAlchemySeeds(seeds)).toEqual({ ok: false, reason });
    });
});
