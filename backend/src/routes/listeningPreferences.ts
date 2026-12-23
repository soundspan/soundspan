import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../middleware/asyncHandler";
import { requireAuth } from "../middleware/auth";
import {
    getListeningPreferences,
    resetListeningPreferences,
    saveListeningPreferences,
    skipListeningPreferences,
    UnavailableChoicesError,
} from "../services/listenerTaste/listeningPreferences";
import {
    listArtistChoices,
    listGenreChoices,
} from "../services/listenerTaste/tastePickers";
import { previewTasteTracks } from "../services/listenerTaste/tastePreview";
import { sendRouteError } from "../utils/routeErrorResponse";
import {
    encodePickerCursor,
    parseArtistPickerQuery,
    parseGenrePickerQuery,
    parseListeningChoices,
} from "./listeningPreferencesRequest";

const router = Router();

router.use(requireAuth);

/**
 * @openapi
 * components:
 *   schemas:
 *     ListeningPreferences:
 *       type: object
 *       required: [status, artists, genres]
 *       properties:
 *         status:
 *           type: string
 *           nullable: true
 *           enum: [PENDING, COMPLETED, SKIPPED, null]
 *           description: Null for an account that is never prompted
 *         artists:
 *           type: array
 *           items:
 *             type: object
 *             required: [preferenceId, artistId, name, available]
 *             properties:
 *               preferenceId:
 *                 type: string
 *               artistId:
 *                 type: string
 *                 nullable: true
 *                 description: Null while the artist has no playable track
 *               name:
 *                 type: string
 *               available:
 *                 type: boolean
 *         genres:
 *           type: array
 *           items:
 *             type: object
 *             required: [genre, label]
 *             properties:
 *               genre:
 *                 type: string
 *               label:
 *                 type: string
 *     ListeningChoices:
 *       type: object
 *       description: At least one artist or genre is required
 *       properties:
 *         artists:
 *           type: array
 *           maxItems: 20
 *           items:
 *             type: object
 *             description: Send exactly one property. Use preferenceId to keep a saved artist that is unavailable.
 *             properties:
 *               artistId:
 *                 type: string
 *               preferenceId:
 *                 type: string
 *         genres:
 *           type: array
 *           maxItems: 20
 *           items:
 *             type: string
 */

/**
 * @openapi
 * /api/listening-preferences:
 *   get:
 *     summary: Get the caller's taste setup status and saved choices
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Status and saved choices
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ListeningPreferences'
 *       401:
 *         description: Not authenticated
 */
async function handleGet(req: Request, res: Response) {
    res.json(await getListeningPreferences(req.user!.id));
}

/**
 * @openapi
 * /api/listening-preferences:
 *   put:
 *     summary: Replace the caller's saved artists and genres
 *     description: Marks the setup complete. Affects future recommendations only.
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ListeningChoices'
 *     responses:
 *       200:
 *         description: Saved status and choices
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ListeningPreferences'
 *       400:
 *         description: Invalid, empty or oversized choices
 *       401:
 *         description: Not authenticated
 *       409:
 *         description: A choice is no longer in the library. The body lists the rejected artistIds, preferenceIds and genres. Nothing is saved.
 */
async function handlePut(req: Request, res: Response) {
    const parsed = parseListeningChoices(req.body);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    try {
        return res.json(
            await saveListeningPreferences(req.user!.id, parsed.value),
        );
    } catch (error) {
        if (!(error instanceof UnavailableChoicesError)) throw error;
        return sendRouteError(
            res,
            409,
            "Some choices are no longer in the library. Remove them and save again.",
            { code: "CHOICES_UNAVAILABLE", ...error.rejected },
        );
    }
}

/**
 * @openapi
 * /api/listening-preferences:
 *   delete:
 *     summary: Clear the caller's saved choices
 *     description: Sets the status to SKIPPED. Affects future recommendations only.
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       204:
 *         description: Choices cleared
 *       401:
 *         description: Not authenticated
 */
async function handleDelete(req: Request, res: Response) {
    await resetListeningPreferences(req.user!.id);
    res.status(204).end();
}

/**
 * @openapi
 * /api/listening-preferences/skip:
 *   post:
 *     summary: Dismiss the taste setup prompt
 *     description: Moves a pending setup to SKIPPED. A completed setup is unchanged.
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       204:
 *         description: Prompt dismissed
 *       401:
 *         description: Not authenticated
 */
async function handleSkip(req: Request, res: Response) {
    await skipListeningPreferences(req.user!.id);
    res.status(204).end();
}

/**
 * @openapi
 * /api/listening-preferences/artists:
 *   get:
 *     summary: Search the artists a listener can choose
 *     description: Lists artists with a visible track. Artists stored on this server come first.
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *           maxLength: 100
 *         description: Matches the artist name or its display name
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 50
 *           default: 30
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The nextCursor value of the previous page
 *     responses:
 *       200:
 *         description: One page of artists
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [items, nextCursor]
 *               properties:
 *                 items:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [artistId, name, local]
 *                     properties:
 *                       artistId:
 *                         type: string
 *                       name:
 *                         type: string
 *                       local:
 *                         type: boolean
 *                         description: False when only a federated peer has the music
 *                 nextCursor:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: Invalid query or cursor
 *       401:
 *         description: Not authenticated
 */
async function handleArtists(req: Request, res: Response) {
    const parsed = parseArtistPickerQuery(req.query);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    const page = await listArtistChoices(parsed.value);
    return res.json({
        items: page.items,
        nextCursor: encodePickerCursor(page.nextCursor),
    });
}

/**
 * @openapi
 * /api/listening-preferences/genres:
 *   get:
 *     summary: Search the genres a listener can choose
 *     description: >-
 *       Lists every genre with a visible track. Genres stored on this server
 *       come first, then the most used. Two kinds of tag are left out: tags
 *       that equal an artist name, and tags longer than 100 characters.
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *           maxLength: 100
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 50
 *           default: 30
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The nextCursor value of the previous page
 *     responses:
 *       200:
 *         description: One page of genres
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [items, nextCursor]
 *               properties:
 *                 items:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [genre, label, local]
 *                     properties:
 *                       genre:
 *                         type: string
 *                         description: Case-folded value to save
 *                       label:
 *                         type: string
 *                       local:
 *                         type: boolean
 *                         description: False when only a federated peer has the music
 *                 nextCursor:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: Invalid query or cursor
 *       401:
 *         description: Not authenticated
 */
async function handleGenres(req: Request, res: Response) {
    const parsed = parseGenrePickerQuery(req.query);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    const page = await listGenreChoices(parsed.value);
    return res.json({
        items: page.items,
        nextCursor: encodePickerCursor(page.nextCursor),
    });
}

/**
 * @openapi
 * /api/listening-preferences/preview:
 *   post:
 *     summary: Sample playable tracks for unsaved choices
 *     description: Saves nothing. Excludes tracks the caller dislikes and balances artists.
 *     tags: [Listening Preferences]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ListeningChoices'
 *     responses:
 *       200:
 *         description: At most 20 tracks
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [tracks]
 *               properties:
 *                 tracks:
 *                   type: array
 *                   maxItems: 20
 *                   items:
 *                     type: object
 *       400:
 *         description: Invalid, empty or oversized choices
 *       401:
 *         description: Not authenticated
 */
async function handlePreview(req: Request, res: Response) {
    const parsed = parseListeningChoices(req.body);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    const tracks = await previewTasteTracks(req.user!.id, parsed.value);
    return res.json({ tracks });
}

router.get("/", asyncHandler(handleGet));
router.put("/", asyncHandler(handlePut));
router.delete("/", asyncHandler(handleDelete));
router.post("/skip", asyncHandler(handleSkip));
router.get("/artists", asyncHandler(handleArtists));
router.get("/genres", asyncHandler(handleGenres));
router.post("/preview", asyncHandler(handlePreview));

export default router;
