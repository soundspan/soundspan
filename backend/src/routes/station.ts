import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../middleware/asyncHandler";
import { requireAuth } from "../middleware/auth";
import {
    nextStationTracks,
    StationSourcesUnavailableError,
} from "../services/personalStation/personalStation";
import {
    loadStationTuning,
    saveStationTuning,
} from "../services/personalStation/stationSettings";
import { sendRouteError } from "../utils/routeErrorResponse";
import { parseStationRequest, parseStationTuning } from "./stationRequest";

const router = Router();

router.use(requireAuth);

/**
 * @openapi
 * components:
 *   schemas:
 *     PersonalStationSettings:
 *       type: object
 *       required: [familiarity, energy, sources]
 *       properties:
 *         familiarity:
 *           type: integer
 *           minimum: 0
 *           maximum: 100
 *           description: 0 favors songs the caller has not played and 100 favors familiar songs. The other kind fills places that stay open.
 *         energy:
 *           type: integer
 *           nullable: true
 *           minimum: 0
 *           maximum: 100
 *           description: 0 is calm and 100 is energetic. Null means any energy.
 *         sources:
 *           type: string
 *           enum: [LIBRARY, ALL]
 *           description: LIBRARY uses local files only. ALL adds online peers and songs the caller liked on a connected TIDAL account or on YouTube Music while it is enabled.
 */

/**
 * @openapi
 * /api/station/personal/settings:
 *   get:
 *     summary: Get the caller's personal station tuning
 *     tags: [Personal Station]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Saved tuning, or the defaults
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PersonalStationSettings'
 *       401:
 *         description: Not authenticated
 */
async function handleGetSettings(req: Request, res: Response) {
    res.json(await loadStationTuning(req.user!.id));
}

/**
 * @openapi
 * /api/station/personal/settings:
 *   put:
 *     summary: Replace the caller's personal station tuning
 *     description: Applies to batches requested afterwards.
 *     tags: [Personal Station]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/PersonalStationSettings'
 *     responses:
 *       200:
 *         description: Saved tuning
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PersonalStationSettings'
 *       400:
 *         description: Invalid tuning
 *       401:
 *         description: Not authenticated
 */
async function handlePutSettings(req: Request, res: Response) {
    const parsed = parseStationTuning(req.body);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    return res.json(await saveStationTuning(req.user!.id, parsed.value));
}

/**
 * @openapi
 * /api/station/personal/next:
 *   post:
 *     summary: Get the next tracks of the caller's personal station
 *     description: >-
 *       Selects playable tracks from the caller's saved tuning, likes and play
 *       history. Disliked recordings never appear. The request changes nothing
 *       and never downloads music.
 *     tags: [Personal Station]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [limit]
 *             properties:
 *               limit:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 25
 *               recentTracks:
 *                 type: array
 *                 maxItems: 200
 *                 description: Heard and queued tracks in play order, newest last
 *                 items:
 *                   type: object
 *                   required: [source, id]
 *                   properties:
 *                     source:
 *                       type: string
 *                       enum: [library, tidal, youtube]
 *                     id:
 *                       type: string
 *                       description: Library track id, TIDAL track id or YouTube video id
 *               recentArtists:
 *                 type: array
 *                 maxItems: 50
 *                 description: Artist names in play order, newest last
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Tracks in play order
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [tracks, relaxation, exhausted, sources]
 *               properties:
 *                 tracks:
 *                   type: array
 *                   maxItems: 25
 *                   items:
 *                     type: object
 *                 relaxation:
 *                   type: string
 *                   enum: [strict, recent_plays, artist_cap, repeats]
 *                   description: The loosest rule that was needed to fill the batch
 *                 exhausted:
 *                   type: boolean
 *                   description: True when no eligible track is left
 *                 sources:
 *                   type: string
 *                   enum: [LIBRARY, ALL]
 *                   description: The saved source setting that selected this batch
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Not authenticated
 *       503:
 *         description: A source failed and no other track is available. Retry later.
 */
async function handleNext(req: Request, res: Response) {
    const parsed = parseStationRequest(req.body);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    try {
        return res.json(await nextStationTracks(req.user!.id, parsed.value));
    } catch (error) {
        if (!(error instanceof StationSourcesUnavailableError)) throw error;
        res.set("Retry-After", "5");
        return sendRouteError(
            res,
            503,
            "Some music sources are not available. Try again.",
            { code: "STATION_SOURCES_UNAVAILABLE" },
        );
    }
}

router.get("/personal/settings", asyncHandler(handleGetSettings));
router.put("/personal/settings", asyncHandler(handlePutSettings));
router.post("/personal/next", asyncHandler(handleNext));

export default router;
