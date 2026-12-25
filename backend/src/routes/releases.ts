import { logger } from "../utils/logger";

/** Release Radar API: recent and upcoming releases for the caller. */

import { Router, type Request, type Response } from "express";
import { lidarrService } from "../services/lidarr";
import { prisma } from "../utils/db";
import { parseBoundedInt } from "../utils/queryParams";
import { asyncHandler } from "../middleware/asyncHandler";
import { requireAuth } from "../middleware/auth";
import { setReleaseHidden } from "../services/listenerDiscovery/newReleases";
import { lookUpAlbumCover } from "../services/metadata/albumCoverResolver";
import { loadReleaseRadar } from "../services/listenerDiscovery/releaseRadar";
import { isValidMbid } from "../utils/musicIds";
import { sendRouteError } from "../utils/routeErrorResponse";
import {
    sortByReleaseDateAsc,
    sortByReleaseDateDesc,
} from "../services/releaseContracts";

const router = Router();

// Every @openapi block below already documents authenticated access + a 401
// response, but nothing enforced it (roadmap 1.9.0 plan / #59 WS4 item 2).
// Router-wide guard, matching the apiKeys.ts:11 precedent: every route here
// needs the same tier (authenticated user), so mount once rather than per-route.
router.use(requireAuth);

const MAX_NAME_LENGTH = 500;

/** Read an artist or album name from the query. */
function readName(value: unknown): string | null {
    if (typeof value !== "string" || value.length > MAX_NAME_LENGTH) {
        return null;
    }
    return value.trim() || null;
}

const sendInvalidId = (res: Response) =>
    sendRouteError(res, 400, "Invalid release group id");

/**
 * @openapi
 * components:
 *   schemas:
 *     RadarRelease:
 *       type: object
 *       required: [id, title, artistName, artistCredit, albumMbid, type, releaseDate, coverUrl, coverPending, source, status, inLibrary, canDownload]
 *       properties:
 *         id:
 *           oneOf: [{ type: string }, { type: integer }]
 *         title:
 *           type: string
 *         artistName:
 *           type: string
 *           description: First credited artist
 *         artistCredit:
 *           type: string
 *           description: All credited artists as printed
 *         artistMbid:
 *           type: string
 *         albumMbid:
 *           type: string
 *           description: MusicBrainz release group id
 *         type:
 *           type: string
 *           nullable: true
 *           description: Album, EP or Single, when the source says
 *         releaseDate:
 *           type: string
 *         coverUrl:
 *           type: string
 *           nullable: true
 *         coverPending:
 *           type: boolean
 *           description: True while no lookup has decided whether a cover exists
 *         source:
 *           type: string
 *           enum: [lidarr, musicbrainz]
 *         status:
 *           type: string
 *           enum: [upcoming, released, available]
 *         inLibrary:
 *           type: boolean
 *         canDownload:
 *           type: boolean
 */

/**
 * @openapi
 * /api/releases/radar:
 *   get:
 *     summary: Get recent and upcoming releases for the caller
 *     description: >
 *       Lists releases by the artists that the caller plays, likes or picked,
 *       joined with the Lidarr calendar when Lidarr is set up. Releases that
 *       the caller hid are left out. Releases from MusicBrainz
 *       are stored for 90 days in both directions. The request reads stored
 *       data and never waits for MusicBrainz.
 *     tags: [Releases]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: daysBack
 *         schema:
 *           type: integer
 *           default: 30
 *         description: Number of days to look back for recent releases
 *       - in: query
 *         name: daysAhead
 *         schema:
 *           type: integer
 *           default: 90
 *         description: Number of days to look ahead for upcoming releases
 *     responses:
 *       200:
 *         description: Upcoming and recent releases with artist counts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [upcoming, recent, isPending, monitoredArtistCount, similarArtistCount]
 *               properties:
 *                 upcoming:
 *                   type: array
 *                   items: { $ref: "#/components/schemas/RadarRelease" }
 *                 recent:
 *                   type: array
 *                   items: { $ref: "#/components/schemas/RadarRelease" }
 *                 isPending:
 *                   type: boolean
 *                   description: True while one of the caller's artists waits for its first lookup
 *                 monitoredArtistCount:
 *                   type: integer
 *                 similarArtistCount:
 *                   type: integer
 *       401:
 *         description: Not authenticated
 */
router.get("/radar", async (req, res) => {
    try {
        const daysBack = parseBoundedInt(req.query.daysBack, 30, 1, 365);
        const daysAhead = parseBoundedInt(req.query.daysAhead, 90, 1, 365);
        res.json(await loadReleaseRadar(req.user!.id, { daysBack, daysAhead }));
    } catch (error) {
        logger.error("[Releases] Radar error:", error);
        res.status(500).json({ error: "Failed to fetch release radar" });
    }
});

/**
 * @openapi
 * /api/releases/{rgMbid}/cover:
 *   get:
 *     summary: Look up the cover of a release
 *     description: Contacts the cover providers when no result is cached.
 *     tags: [Releases]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: rgMbid
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: MusicBrainz release group id
 *       - in: query
 *         name: artist
 *         required: true
 *         schema:
 *           type: string
 *           maxLength: 500
 *         description: First credited artist
 *       - in: query
 *         name: title
 *         required: true
 *         schema:
 *           type: string
 *           maxLength: 500
 *     responses:
 *       200:
 *         description: The cover, or null when no provider has one
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [coverUrl]
 *               properties:
 *                 coverUrl:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: Invalid release group id, or no artist or title
 *       401:
 *         description: Not authenticated
 */
async function handleReleaseCover(req: Request, res: Response) {
    const { rgMbid } = req.params;
    if (!isValidMbid(rgMbid)) return sendInvalidId(res);
    const artistName = readName(req.query.artist);
    const albumTitle = readName(req.query.title);
    if (!artistName || !albumTitle) {
        return sendRouteError(res, 400, "Artist and title are required");
    }
    const coverUrl = await lookUpAlbumCover({
        artistName,
        albumTitle,
        rgMbid: rgMbid.toLowerCase(),
    });
    return res.json({ coverUrl });
}
router.get("/:rgMbid/cover", asyncHandler(handleReleaseCover));

const setHidden = (hidden: boolean) => async (req: Request, res: Response) => {
    const { rgMbid } = req.params;
    if (!isValidMbid(rgMbid)) return sendInvalidId(res);
    await setReleaseHidden(req.user!.id, rgMbid.toLowerCase(), hidden);
    return res.status(204).end();
};

/**
 * @openapi
 * /api/releases/{rgMbid}/hidden:
 *   put:
 *     summary: Never list this release for the caller again
 *     tags: [Releases]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: rgMbid
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: MusicBrainz release group id
 *     responses:
 *       204:
 *         description: The release is hidden
 *       400:
 *         description: Invalid release group id
 *       401:
 *         description: Not authenticated
 *   delete:
 *     summary: Undo hiding a release
 *     tags: [Releases]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: rgMbid
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: MusicBrainz release group id
 *     responses:
 *       204:
 *         description: The release can be listed again
 *       400:
 *         description: Invalid release group id
 *       401:
 *         description: Not authenticated
 */
router.put("/:rgMbid/hidden", asyncHandler(setHidden(true)));
router.delete("/:rgMbid/hidden", asyncHandler(setHidden(false)));

/**
 * @openapi
 * /api/releases/upcoming:
 *   get:
 *     summary: Get only upcoming releases
 *     tags: [Releases]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 90
 *         description: Number of days ahead to look for upcoming releases
 *     responses:
 *       200:
 *         description: Upcoming releases sorted by release date (soonest first)
 *       401:
 *         description: Not authenticated
 */
router.get("/upcoming", async (req, res) => {
    try {
        const daysAhead = parseBoundedInt(req.query.days, 90, 1, 365);

        const now = new Date();
        const endDate = new Date(now);
        endDate.setDate(endDate.getDate() + daysAhead);

        const releases = await lidarrService.getCalendar(now, endDate);

        // Sort by release date (soonest first)
        const sorted = sortByReleaseDateAsc(releases);

        res.json({
            releases: sorted,
            count: sorted.length,
            daysAhead,
        });
    } catch (error: any) {
        logger.error("[Releases] Upcoming error:", error.message);
        res.status(500).json({ error: "Failed to fetch upcoming releases" });
    }
});

/**
 * @openapi
 * /api/releases/recent:
 *   get:
 *     summary: Get recently released albums not yet in the user's library
 *     tags: [Releases]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 30
 *         description: Number of days to look back for recent releases
 *     responses:
 *       200:
 *         description: Recent releases not in library sorted by date (newest first)
 *       401:
 *         description: Not authenticated
 */
router.get("/recent", async (req, res) => {
    try {
        const daysBack = parseBoundedInt(req.query.days, 30, 1, 365);

        const now = new Date();
        const startDate = new Date(now);
        startDate.setDate(startDate.getDate() - daysBack);

        const releases = await lidarrService.getCalendar(startDate, now);

        // Get library albums to mark what's already downloaded
        const libraryAlbums = await prisma.album.findMany({
            select: { rgMbid: true },
        });
        const libraryMbids = new Set(
            libraryAlbums.map((a) => a.rgMbid).filter(Boolean),
        );

        // Filter to releases not in library and sort (newest first)
        const notInLibrary = sortByReleaseDateDesc(
            releases.filter(
                (release) =>
                    !release.hasFile && !libraryMbids.has(release.albumMbid),
            ),
        );

        res.json({
            releases: notInLibrary,
            count: notInLibrary.length,
            daysBack,
            inLibraryCount: releases.length - notInLibrary.length,
        });
    } catch (error: any) {
        logger.error("[Releases] Recent error:", error.message);
        res.status(500).json({ error: "Failed to fetch recent releases" });
    }
});

export default router;
