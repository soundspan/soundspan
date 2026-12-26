import {
    type NextFunction,
    type Request,
    type Response,
    Router,
} from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler";
import { requireAuth } from "../middleware/auth";
import {
    catalogSearchLimiter,
    ytMusicSearchLimiter,
} from "../middleware/rateLimiter";
import { searchCatalog } from "../services/catalogSearch/catalogSearch";
import { withoutLibraryArtists } from "../services/catalogSearch/libraryArtistFilter";
import {
    CATALOG_PROVIDERS,
    CATALOG_RESULT_TYPES,
    MAX_CATALOG_PAGE,
} from "../services/catalogSearch/types";
import { isYtMusicEnabled } from "../services/youtubeMusicCredentials";
import { logger as rootLogger } from "../utils/logger";
import { sendRouteError } from "../utils/routeErrorResponse";
import { BudgetExpiredError } from "../utils/withTimeout";

const logger = rootLogger.child("SearchCatalogRoute");
const router = Router();

const catalogRequest = z.object({
    provider: z.enum(CATALOG_PROVIDERS),
    q: z.string().trim().min(1).max(200),
    type: z.enum(CATALOG_RESULT_TYPES).default("songs"),
    page: z.coerce.number().int().min(1).max(MAX_CATALOG_PAGE).default(1),
});

/**
 * YouTube Music throttles a server that asks too often, so share its limit. A
 * search that never asks YouTube Music does not count.
 */
async function limitYouTube(req: Request, res: Response, next: NextFunction) {
    const { type = "songs" } = req.query;
    if (req.params.provider !== "youtube" || type !== "songs") return next();
    // The search itself reports settings that cannot be read.
    const isEnabled = await isYtMusicEnabled().catch(() => true);
    return isEnabled ? ytMusicSearchLimiter(req, res, next) : next();
}

function sendCatalogFailure(res: Response, provider: string, error: unknown) {
    const timedOut = error instanceof BudgetExpiredError;
    logger.warn("Catalog search failed", { provider, timedOut, error });
    return sendRouteError(
        res,
        503,
        timedOut
            ? "The music catalog took too long to answer"
            : "The music catalog could not be searched",
    );
}

/**
 * @openapi
 * /api/search/catalog/{provider}:
 *   get:
 *     summary: Search one external music catalog
 *     description: >-
 *       Returns one page of songs or albums, or the matching artists that are
 *       not in the library. Call it once per provider to show each catalog as it answers.
 *       Last.fm needs an API key whose owner has Pro, TIDAL needs a session
 *       for the user or the
 *       shared account, and YouTube Music needs the integration to be enabled.
 *       `available` is false when the user cannot use the provider.
 *     tags: [Search]
 *     security: [{ bearerAuth: [] }, { apiKeyAuth: [] }]
 *     parameters:
 *       - { in: path, name: provider, required: true, schema: { type: string, enum: [lastfm, deezer, tidal, youtube] } }
 *       - { in: query, name: q, required: true, schema: { type: string, minLength: 1, maxLength: 200 } }
 *       - { in: query, name: type, schema: { type: string, enum: [songs, artists, albums], default: songs } }
 *       - { in: query, name: page, schema: { type: integer, minimum: 1, maximum: 6, default: 1 } }
 *     responses:
 *       200:
 *         description: One page of results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [provider, available, items, hasMore, alias]
 *               properties:
 *                 provider: { type: string, enum: [lastfm, deezer, tidal, youtube] }
 *                 available: { type: boolean }
 *                 hasMore: { type: boolean }
 *                 alias:
 *                   type: object
 *                   nullable: true
 *                   description: Corrected artist spelling that Last.fm searched for.
 *                   properties:
 *                     original: { type: string }
 *                     canonical: { type: string }
 *                     mbid: { type: string }
 *                 items:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [provider, id]
 *                     properties:
 *                       provider: { type: string }
 *                       id: { type: string }
 *                       title: { type: string, description: Songs and albums }
 *                       artist: { type: string, description: Songs and albums }
 *                       album: { type: string, nullable: true, description: Songs only }
 *                       durationSec: { type: number, nullable: true, description: Songs only }
 *                       isrc: { type: string, nullable: true, description: Songs only }
 *                       tidalTrackId: { type: integer, description: TIDAL songs only }
 *                       youtubeVideoId: { type: string, description: YouTube Music songs only }
 *                       kind: { type: string, nullable: true, description: Albums only }
 *                       year: { type: integer, nullable: true, description: Albums only }
 *                       trackCount: { type: integer, nullable: true, description: Albums only }
 *                       name: { type: string, description: Artists only }
 *                       image: { type: string, nullable: true }
 *                       mbid: { type: string, nullable: true }
 *                       listeners: { type: number, nullable: true }
 *       400: { description: Invalid search request }
 *       401: { description: Not authenticated }
 *       429: { description: Too many catalog searches }
 *       503: { description: The provider failed or took too long }
 */
router.get(
    "/catalog/:provider",
    requireAuth,
    catalogSearchLimiter,
    limitYouTube,
    asyncHandler(async (req: Request, res: Response) => {
        const parsed = catalogRequest.safeParse({
            ...req.query,
            provider: req.params.provider,
        });
        if (!parsed.success)
            return sendRouteError(res, 400, "Invalid catalog search");
        const { provider, q: query, type, page } = parsed.data;
        try {
            const result = await searchCatalog({
                provider,
                type,
                query,
                page,
                userId: req.user!.id,
            });
            const items = result?.items ?? [];
            res.json({
                provider,
                available: result !== null,
                items:
                    type === "artists"
                        ? await withoutLibraryArtists(
                              items as { name?: unknown }[],
                          )
                        : items,
                hasMore: result?.hasMore ?? false,
                alias: result?.alias ?? null,
            });
        } catch (error) {
            return sendCatalogFailure(res, provider, error);
        }
    }),
);

export default router;
