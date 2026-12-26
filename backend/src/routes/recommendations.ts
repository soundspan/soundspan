import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../middleware/asyncHandler";
import {
    findSuggestionImage,
    listArtistSuggestions,
    MAX_SUGGESTIONS,
    setSuggestionHidden,
} from "../services/listenerDiscovery/artistSuggestions";
import {
    listNewReleases,
    MAX_NEW_RELEASES,
} from "../services/listenerDiscovery/newReleases";
import {
    listTrendingSongs,
    MAX_TRENDING_SONGS,
} from "../services/listenerDiscovery/trendingSongs";
import { loadTrackRecommendations } from "../services/trackRecommendations";
import { logger } from "../utils/logger";
import { prismaErrorSummary } from "../utils/prismaErrors";
import { requireAuthOrToken } from "../middleware/auth";
import { prisma } from "../utils/db";
import { parseBoundedInt } from "../utils/queryParams";
import { sendRouteError } from "../utils/routeErrorResponse";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";

const router = Router();
const trackLog = logger.child("Recommendations.Tracks");

router.use(requireAuthOrToken);

/**
 * @openapi
 * /api/recommendations/for-you:
 *   get:
 *     summary: Get artists outside the library that fit the caller
 *     description: >
 *       The shelf changes once a day. It follows the caller's plays, likes,
 *       dislikes and saved artist and genre picks from every source. Hidden
 *       artists and artists in the library are left out. The request reads
 *       stored data only and never contacts a provider.
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           minimum: 1
 *           maximum: 20
 *         description: Maximum number of artists to return
 *     responses:
 *       200:
 *         description: Suggested artists, each with the reason for it
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [artists]
 *               properties:
 *                 artists:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [id, name, mbid, coverArt, coverPending, reason, reasonArtist]
 *                     properties:
 *                       id:
 *                         type: string
 *                         description: Suggestion id, not an artist id
 *                       name:
 *                         type: string
 *                       mbid:
 *                         type: string
 *                         nullable: true
 *                       coverArt:
 *                         type: string
 *                         nullable: true
 *                       coverPending:
 *                         type: boolean
 *                         description: True while no lookup has decided whether a picture exists
 *                       reason:
 *                         type: string
 *                         enum: [played, liked, picked, library]
 *                       reasonArtist:
 *                         type: string
 *                         description: Artist behind the suggestion
 *       401:
 *         description: Not authenticated
 */
async function handleForYou(req: Request, res: Response) {
    const limit = parseBoundedInt(req.query.limit, 10, 1, MAX_SUGGESTIONS);
    res.json({ artists: await listArtistSuggestions(req.user!.id, limit) });
}
router.get("/for-you", asyncHandler(handleForYou));

/**
 * @openapi
 * /api/recommendations/for-you/{id}/image:
 *   get:
 *     summary: Look up the picture of one of the caller's suggested artists
 *     description: Contacts the picture providers when no result is cached.
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Suggestion id
 *     responses:
 *       200:
 *         description: The picture, or null when no provider has one
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [coverArt]
 *               properties:
 *                 coverArt:
 *                   type: string
 *                   nullable: true
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: The caller has no such suggestion
 */
async function handleSuggestionImage(req: Request, res: Response) {
    const image = await findSuggestionImage(
        req.user!.id,
        String(req.params.id),
    );
    if (!image) return sendRouteError(res, 404, "Suggestion not found");
    return res.json(image);
}
router.get("/for-you/:id/image", asyncHandler(handleSuggestionImage));

const setHidden = (hidden: boolean) => async (req: Request, res: Response) => {
    const found = await setSuggestionHidden(
        req.user!.id,
        String(req.params.id),
        hidden,
    );
    if (!found) return sendRouteError(res, 404, "Suggestion not found");
    return res.status(204).end();
};

/**
 * @openapi
 * /api/recommendations/for-you/{id}/hidden:
 *   put:
 *     summary: Never suggest this artist to the caller again
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Suggestion id
 *     responses:
 *       204:
 *         description: The artist is hidden
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: The caller has no such suggestion
 *   delete:
 *     summary: Undo hiding a suggested artist
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Suggestion id
 *     responses:
 *       204:
 *         description: The artist can be suggested again
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: The caller has no such suggestion
 */
router.put("/for-you/:id/hidden", asyncHandler(setHidden(true)));
router.delete("/for-you/:id/hidden", asyncHandler(setHidden(false)));

/**
 * @openapi
 * /api/recommendations/releases:
 *   get:
 *     summary: Get new releases that fit the caller and are not in the library
 *     description: >
 *       Albums, EPs and singles of the last 90 days by the artists that the
 *       caller plays, likes or picked. The selection changes once a day. The
 *       request reads stored data only. While one of the caller's artists waits
 *       for its first lookup, `isPending` is true and more releases can follow.
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           minimum: 1
 *           maximum: 20
 *         description: Maximum number of releases to return
 *     responses:
 *       200:
 *         description: New releases, newest first
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [releases, isPending]
 *               properties:
 *                 releases:
 *                   type: array
 *                   items: { $ref: "#/components/schemas/RadarRelease" }
 *                 isPending:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 */
async function handleNewReleases(req: Request, res: Response) {
    const limit = parseBoundedInt(
        req.query.limit,
        MAX_NEW_RELEASES,
        1,
        MAX_NEW_RELEASES,
    );
    res.json(await listNewReleases(req.user!.id, limit));
}
router.get("/releases", asyncHandler(handleNewReleases));

/**
 * @openapi
 * /api/recommendations/trending:
 *   get:
 *     summary: Get the global song chart in the order that fits the caller
 *     description: >
 *       Songs of artists that the caller plays, or of similar ones, come first
 *       in an order that changes once a day. The others follow in chart order.
 *       Disliked songs and artists, and artists that the caller hid, are left
 *       out. The request reads stored data only and never contacts a provider.
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           minimum: 1
 *           maximum: 20
 *         description: Maximum number of songs to return
 *     responses:
 *       200:
 *         description: >
 *           Songs of the chart. The list is empty until the server has a
 *           Last.fm key and has read the chart.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [songs]
 *               properties:
 *                 songs:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [id, title, artist, album, durationSec, isrc, coverUrl, libraryTrack]
 *                     properties:
 *                       id:
 *                         type: string
 *                       title:
 *                         type: string
 *                       artist:
 *                         type: string
 *                       album:
 *                         type: string
 *                         nullable: true
 *                       durationSec:
 *                         type: integer
 *                         nullable: true
 *                       isrc:
 *                         type: string
 *                         nullable: true
 *                       coverUrl:
 *                         type: string
 *                         nullable: true
 *                       libraryTrack:
 *                         type: object
 *                         nullable: true
 *                         description: The copy in the library or on a linked server, ready to play
 *       401:
 *         description: Not authenticated
 */
async function handleTrending(req: Request, res: Response) {
    const limit = parseBoundedInt(
        req.query.limit,
        MAX_TRENDING_SONGS,
        1,
        MAX_TRENDING_SONGS,
    );
    res.json({ songs: await listTrendingSongs(req.user!.id, limit) });
}
router.get("/trending", asyncHandler(handleTrending));

/**
 * @openapi
 * /api/recommendations:
 *   get:
 *     summary: Get similar artist recommendations for a seed artist
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: seedArtistId
 *         required: true
 *         schema:
 *           type: string
 *         description: ID of the seed artist to find similar artists for
 *     responses:
 *       200:
 *         description: Similar artists with top albums and similarity scores
 *       400:
 *         description: seedArtistId is required
 *       404:
 *         description: Artist not found
 *       401:
 *         description: Not authenticated
 */
router.get("/", async (req, res) => {
    try {
        const { seedArtistId } = req.query;

        if (!seedArtistId) {
            return res.status(400).json({ error: "seedArtistId required" });
        }

        // Get seed artist
        const seedArtist = await prisma.artist.findUnique({
            where: { id: seedArtistId as string },
        });

        if (!seedArtist) {
            return res.status(404).json({ error: "Artist not found" });
        }

        // Get similar artists from database
        const similarArtists = await prisma.similarArtist.findMany({
            where: { fromArtistId: seedArtistId as string },
            orderBy: { weight: "desc" },
            take: 20,
        });

        // Batch fetch all data instead of N+1 queries per similar artist
        const similarArtistIds = similarArtists.map((s) => s.toArtistId);

        const [artists, albums, ownedAlbums] = await Promise.all([
            prisma.artist.findMany({
                where: { id: { in: similarArtistIds } },
                select: { id: true, mbid: true, name: true, heroUrl: true },
            }),
            prisma.album.findMany({
                where: { artistId: { in: similarArtistIds } },
                include: { artist: true },
                orderBy: { year: "desc" },
            }),
            prisma.ownedAlbum.findMany({
                where: { artistId: { in: similarArtistIds } },
                select: { artistId: true, rgMbid: true },
            }),
        ]);

        const artistMap = new Map(artists.map((a) => [a.id, a]));
        const albumsByArtist = new Map<string, typeof albums>();
        for (const album of albums) {
            const list = albumsByArtist.get(album.artistId) || [];
            list.push(album);
            albumsByArtist.set(album.artistId, list);
        }
        const ownedByArtist = new Map<string, Set<string>>();
        for (const o of ownedAlbums) {
            const set = ownedByArtist.get(o.artistId) || new Set();
            set.add(o.rgMbid);
            ownedByArtist.set(o.artistId, set);
        }

        const recommendations = similarArtists.map((similar) => {
            const artist = artistMap.get(similar.toArtistId);
            const artistAlbums = (
                albumsByArtist.get(similar.toArtistId) || []
            ).slice(0, 3);
            const ownedRgMbids =
                ownedByArtist.get(similar.toArtistId) || new Set();

            return {
                artist: {
                    id: artist?.id,
                    mbid: artist?.mbid,
                    name: artist?.name,
                    heroUrl: artist?.heroUrl,
                },
                similarity: similar.weight,
                topAlbums: artistAlbums.map((album) => ({
                    ...album,
                    owned: ownedRgMbids.has(album.rgMbid),
                })),
            };
        });

        res.json({
            seedArtist: {
                id: seedArtist.id,
                name: seedArtist.name,
            },
            recommendations,
        });
    } catch (error) {
        logger.error("Get recommendations error:", error);
        res.status(500).json({ error: "Failed to get recommendations" });
    }
});

/**
 * @openapi
 * /api/recommendations/albums:
 *   get:
 *     summary: Get album recommendations based on a seed album
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: seedAlbumId
 *         required: true
 *         schema:
 *           type: string
 *         description: ID of the seed album to find similar albums for
 *     responses:
 *       200:
 *         description: Recommended albums from similar artists and matching genres
 *       400:
 *         description: seedAlbumId is required
 *       404:
 *         description: Album not found
 *       401:
 *         description: Not authenticated
 */
router.get("/albums", async (req, res) => {
    try {
        const { seedAlbumId } = req.query;

        if (!seedAlbumId) {
            return res.status(400).json({ error: "seedAlbumId required" });
        }

        // Get seed album
        const seedAlbum = await prisma.album.findUnique({
            where: { id: seedAlbumId as string },
            include: {
                artist: true,
                tracks: {
                    include: {
                        trackGenres: {
                            include: {
                                genre: true,
                            },
                        },
                    },
                },
            },
        });

        if (!seedAlbum) {
            return res.status(404).json({ error: "Album not found" });
        }

        // Get genre tags from the album's tracks
        const genreTags = Array.from(
            new Set(
                seedAlbum.tracks.flatMap((track) =>
                    track.trackGenres.map((tg) => tg.genre.name),
                ),
            ),
        );

        // Strategy 1: Get albums from similar artists
        const similarArtists = await prisma.similarArtist.findMany({
            where: { fromArtistId: seedAlbum.artistId },
            orderBy: { weight: "desc" },
            take: 10,
        });

        const similarArtistAlbums = await prisma.album.findMany({
            where: {
                artistId: { in: similarArtists.map((sa) => sa.toArtistId) },
                id: { not: seedAlbumId as string }, // Exclude seed album
            },
            include: {
                artist: true,
            },
            orderBy: { year: "desc" },
            take: 15,
        });

        // Strategy 2: Get albums with matching genres
        let genreMatchAlbums: any[] = [];
        if (genreTags.length > 0) {
            genreMatchAlbums = await prisma.album.findMany({
                where: {
                    id: { not: seedAlbumId as string },
                    tracks: {
                        some: {
                            trackGenres: {
                                some: {
                                    genre: {
                                        name: { in: genreTags },
                                    },
                                },
                            },
                        },
                    },
                },
                include: {
                    artist: true,
                },
                take: 10,
            });
        }

        // Combine and deduplicate
        const allAlbums = [...similarArtistAlbums, ...genreMatchAlbums];
        const uniqueAlbums = Array.from(
            new Map(allAlbums.map((album) => [album.id, album])).values(),
        );

        // Batch check ownership instead of N+1
        const slicedAlbums = uniqueAlbums.slice(0, 20);
        const artistIdsForOwnership = [
            ...new Set(slicedAlbums.map((a) => a.artistId)),
        ];
        const ownedAlbumsForRec = await prisma.ownedAlbum.findMany({
            where: { artistId: { in: artistIdsForOwnership } },
            select: { rgMbid: true },
        });
        const ownedRgMbidSet = new Set(ownedAlbumsForRec.map((o) => o.rgMbid));

        const recommendations = slicedAlbums.map((album) => ({
            ...album,
            owned: ownedRgMbidSet.has(album.rgMbid),
        }));

        res.json({
            seedAlbum: {
                id: seedAlbum.id,
                title: seedAlbum.title,
                artist: seedAlbum.artist.name,
            },
            recommendations,
        });
    } catch (error) {
        logger.error("Get album recommendations error:", error);
        res.status(500).json({
            error: "Failed to get album recommendations",
        });
    }
});

/**
 * @openapi
 * /api/recommendations/tracks:
 *   get:
 *     summary: Get track recommendations using Last.fm similarity
 *     tags: [Recommendations]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: seedTrackId
 *         schema:
 *           type: string
 *         description: ID of the seed track (falls back to artist+title if not in DB)
 *       - in: query
 *         name: artist
 *         schema:
 *           type: string
 *         description: Artist name (used as fallback when seedTrackId is unavailable)
 *       - in: query
 *         name: title
 *         schema:
 *           type: string
 *         description: Track title (used as fallback when seedTrackId is unavailable)
 *     responses:
 *       200:
 *         description: Similar tracks with library match info and confidence scores
 *       400:
 *         description: seedTrackId or artist+title required
 *       401:
 *         description: Not authenticated
 */
router.get("/tracks", async (req, res) => {
    try {
        const { seedTrackId, artist, title } = req.query;
        if (!seedTrackId && !artist) {
            return res
                .status(400)
                .json({ error: "seedTrackId or artist+title required" });
        }
        const result = await loadTrackRecommendations({
            seedTrackId:
                typeof seedTrackId === "string" ? seedTrackId : undefined,
            artist: typeof artist === "string" ? artist : undefined,
            title: typeof title === "string" ? title : undefined,
        });
        if (!result)
            return res
                .status(400)
                .json({ error: "Could not resolve seed artist and title" });
        res.json(result);
    } catch (error) {
        const cause =
            error instanceof RangeError
                ? { name: "RangeError" }
                : (prismaErrorSummary(error) ?? { name: "unknown" });
        trackLog.error("Failed to get track recommendations", cause);
        res.status(500).json({ error: "Failed to get track recommendations" });
    }
});

export default router;
