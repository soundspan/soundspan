import type { Request, Response } from "express";
import { getActiveSpace } from "../services/embeddingSpaces";
import {
    fetchEmbeddingsByTrackIds,
    findNearestToEmbedding,
} from "../services/trackEmbeddings";
import {
    blendAlchemySeeds,
    type AlchemyBlendFailure,
} from "../services/vibeAlchemyBlend";
import { blendEmbeddings } from "../utils/embedding";
import { logger } from "../utils/logger";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { parseAlchemyRequest, type AlchemyRequest } from "./vibeAlchemyRequest";
import { formatNearestTrack } from "./vibeTrackPayload";

type SeedEmbeddings =
    | { ok: true; trackIds: string[]; embeddings: number[][] }
    | { ok: false; missingTrackIds: string[] };

type AlchemyQuery =
    | { ok: true; vector: number[] }
    | { ok: false; status: 400 | 422; error: string };

const BLEND_FAILURE_MESSAGES: Record<AlchemyBlendFailure, string> = {
    more_cancels:
        'The "more" tracks cancel each other out. Change their weights or remove one.',
    less_cancels:
        'The "less" tracks cancel each other out. Change their weights or remove one.',
    invalid_seeds:
        "The vibe data of these tracks cannot be combined. Analyze them again or pick other tracks.",
};

/** Read seed embeddings from one space and put them back in request order. */
async function loadSeedEmbeddings(
    requestedIds: readonly unknown[],
    spaceId: string,
): Promise<SeedEmbeddings> {
    const queryIds = new Set(
        requestedIds.filter((id): id is string => typeof id === "string"),
    );
    const rows = await fetchEmbeddingsByTrackIds([...queryIds], spaceId);
    const embeddingById = new Map(
        rows.map((row) => [row.trackId, row.embedding]),
    );
    const trackIds: string[] = [];
    const embeddings: number[][] = [];
    const missing = new Set<string>();
    for (const id of requestedIds) {
        const embedding =
            typeof id === "string" ? embeddingById.get(id) : undefined;
        if (embedding) {
            trackIds.push(id as string);
            embeddings.push(embedding);
        } else {
            missing.add(String(id));
        }
    }
    return missing.size > 0
        ? { ok: false, missingTrackIds: [...missing] }
        : { ok: true, trackIds, embeddings };
}

/**
 * Blend under the positive-only contract. All-zero weights would divide by
 * zero and fill the vector with NaN, which pgvector rejects. A zero vector has
 * no cosine distance to any track.
 */
function buildPositiveQuery(
    embeddings: number[][],
    weights: number[],
): AlchemyQuery {
    const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
    if (!Number.isFinite(weightSum) || weightSum <= 0) {
        return {
            ok: false,
            status: 400,
            error: "weights must sum to a positive value",
        };
    }
    const vector = blendEmbeddings(embeddings, weights);
    return vector.every((value) => value === 0)
        ? { ok: false, status: 422, error: BLEND_FAILURE_MESSAGES.more_cancels }
        : { ok: true, vector };
}

function buildAlchemyQuery(
    { weights, directions }: AlchemyRequest,
    embeddings: number[][],
): AlchemyQuery {
    if (!directions) return buildPositiveQuery(embeddings, weights);
    const blend = blendAlchemySeeds(
        embeddings.map((embedding, index) => ({
            embedding,
            weight: weights[index],
            direction: directions[index],
        })),
    );
    return blend.ok
        ? blend
        : {
              ok: false,
              status: 422,
              error: BLEND_FAILURE_MESSAGES[blend.reason],
          };
}

/**
 * @openapi
 * /api/vibe/alchemy:
 *   post:
 *     summary: Blend tracks to find others that match, or that avoid a sound
 *     description: >-
 *       Combines the embeddings of 2 to 10 tracks into one query and returns the nearest tracks.
 *       Ingredient tracks are never part of the results. The request does not read or change likes and dislikes.
 *       Without `directions` every track attracts results. Negative weights count as 0, a weights array of
 *       the wrong length means equal weights, and duplicate track IDs are allowed.
 *       With `directions` the request is strict. The "less" tracks push results away from their shared sound.
 *       The push grows with their share of the total weight and never outweighs the "more" tracks.
 *     tags: [Vibe]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             oneOf:
 *               - title: Positive-only blend
 *                 type: object
 *                 required: [trackIds]
 *                 not: { required: [directions] }
 *                 properties:
 *                   trackIds:
 *                     type: array
 *                     items: { type: string }
 *                     minItems: 2
 *                     maxItems: 10
 *                     description: Tracks to blend. A repeated ID counts once for each occurrence.
 *                   weights:
 *                     type: array
 *                     items: { type: number }
 *                     description: >-
 *                       One weight for each track ID. A negative weight counts as 0. An array of another length
 *                       means equal weights. The sum must be positive.
 *                   limit:
 *                     type: number
 *                     default: 20
 *                     description: Number of results. Bounded to 1 through 100, and fractions are cut off.
 *               - title: Directional blend
 *                 type: object
 *                 required: [trackIds, directions]
 *                 properties:
 *                   trackIds:
 *                     type: array
 *                     items: { type: string, minLength: 1 }
 *                     minItems: 2
 *                     maxItems: 10
 *                     uniqueItems: true
 *                     description: Tracks to blend, across both directions
 *                   directions:
 *                     type: array
 *                     items: { type: string, enum: [more, less] }
 *                     minItems: 2
 *                     maxItems: 10
 *                     description: One direction for each track ID. At least one "more" track needs a weight above 0.
 *                   weights:
 *                     type: array
 *                     items: { type: number, minimum: 0, maximum: 100 }
 *                     minItems: 2
 *                     maxItems: 10
 *                     description: One weight for each track ID. Defaults to equal weights. A weight of 0 has no influence.
 *                   limit:
 *                     type: number
 *                     default: 20
 *                     description: Number of results. Bounded to 1 through 100, and fractions are cut off.
 *     responses:
 *       200:
 *         description: Tracks nearest to the blend, closest first. The list is empty when nothing else is analyzed.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [ingredients, weights, tracks]
 *               properties:
 *                 ingredients:
 *                   type: array
 *                   items: { type: string }
 *                 weights:
 *                   type: array
 *                   items: { type: number }
 *                   description: Weights that were applied
 *                 directions:
 *                   type: array
 *                   items: { type: string, enum: [more, less] }
 *                   description: Directions that were applied. Present only when the request had them.
 *                 tracks:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [id, title, distance, similarity, loudnessLufs, truePeakDb, album, artist, audioFeatures]
 *                     properties:
 *                       id: { type: string }
 *                       title: { type: string }
 *                       distance: { type: number, description: Cosine distance to the blend }
 *                       similarity: { type: number, minimum: 0, maximum: 1 }
 *                       loudnessLufs: { type: number, nullable: true }
 *                       truePeakDb: { type: number, nullable: true }
 *                       album:
 *                         type: object
 *                         properties:
 *                           id: { type: string }
 *                           title: { type: string }
 *                           coverUrl: { type: string, nullable: true }
 *                           albumLoudnessLufs: { type: number, nullable: true }
 *                           albumTruePeakDb: { type: number, nullable: true }
 *                       artist:
 *                         type: object
 *                         properties:
 *                           id: { type: string }
 *                           name: { type: string }
 *                       audioFeatures:
 *                         type: object
 *                         properties:
 *                           energy: { type: number, nullable: true }
 *                           valence: { type: number, nullable: true }
 *                           danceability: { type: number, nullable: true }
 *                           arousal: { type: number, nullable: true }
 *       400:
 *         description: >-
 *           Fewer than 2 or more than 10 track IDs. Without `directions`, also weights without a positive sum, or a
 *           weight or ID that cannot be converted. With `directions`, also a length mismatch, an unknown direction,
 *           an empty or non-string ID, a repeated track, a weight outside 0 to 100, or no "more" track with a
 *           weight above 0.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [error]
 *               properties:
 *                 error: { type: string }
 *       401:
 *         description: Not authenticated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [error, code]
 *               properties:
 *                 error: { type: string, example: Not authenticated }
 *                 code: { type: string, enum: [AUTH_REQUIRED] }
 *       404:
 *         description: One or more tracks have no embedding in the active space, or audio analysis is turned off
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - title: Missing embeddings
 *                   type: object
 *                   required: [error, missingTrackIds]
 *                   properties:
 *                     error: { type: string, description: Names the first missing track ID }
 *                     missingTrackIds:
 *                       type: array
 *                       items: { type: string }
 *                 - title: Feature disabled
 *                   type: object
 *                   required: [error, code]
 *                   properties:
 *                     error: { type: string, example: feature disabled }
 *                     code: { type: string, enum: [FEATURE_DISABLED] }
 *       422:
 *         description: >-
 *           The tracks cancel each other out, so the blend has no direction. With `directions`, also embeddings
 *           that cannot be combined.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [error]
 *               properties:
 *                 error: { type: string }
 *       429:
 *         description: Request rate limit exceeded
 *         content:
 *           text/html:
 *             schema: { type: string, example: "Too many requests from this IP, please try again later." }
 *       500:
 *         description: The blend failed unexpectedly
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [error]
 *               properties:
 *                 error: { type: string }
 *       503:
 *         description: The authentication backend is unavailable, so the request could not be checked
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [error, code]
 *               properties:
 *                 error: { type: string, example: Authentication service unavailable }
 *                 code: { type: string, enum: [AUTH_BACKEND_UNAVAILABLE] }
 */
export async function handleAlchemy(req: Request, res: Response) {
    try {
        const parsed = parseAlchemyRequest(req.body);
        if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
        const request = parsed.value;

        // One space id for the seeds and the search: a cutover between the two
        // would otherwise compare vectors from different embedding spaces.
        const { id: spaceId } = await getActiveSpace();
        const seeds = await loadSeedEmbeddings(request.trackIds, spaceId);
        if (!seeds.ok) {
            const { missingTrackIds } = seeds;
            return sendRouteError(
                res,
                404,
                `Track ${missingTrackIds[0]} has no embedding`,
                { missingTrackIds },
            );
        }

        const query = buildAlchemyQuery(request, seeds.embeddings);
        if (!query.ok) return sendRouteError(res, query.status, query.error);

        const nearest = await findNearestToEmbedding(
            query.vector,
            request.limit,
            seeds.trackIds,
            spaceId,
        );
        return res.json({
            ingredients: seeds.trackIds,
            weights: request.weights,
            ...(request.directions && { directions: request.directions }),
            tracks: nearest.map(formatNearestTrack),
        });
    } catch (error) {
        logger.error("Vibe alchemy error:", error);
        return sendInternalRouteError(res, "Failed to compute alchemy blend");
    }
}
