import { Router } from "express";
import { logger } from "../utils/logger";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../utils/db";
import { PLAYBACK_TRACK_INCLUDE } from "../services/playbackTrackInclude";
import { withNumericFileSize } from "../utils/recordingBytes";
import { z } from "zod";
import {
    LOCAL_TRACK_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { offlineDeviceRoutes } from "./offlineDevice";

const router = Router();

router.use(requireAuth);
router.use(offlineDeviceRoutes);

const qualitySchema = z.enum(["original", "high", "medium", "low"]);

const downloadAlbumSchema = z.object({
    quality: qualitySchema.optional(),
});

const completeTrackSchema = z.object({
    localPath: z.string().min(1).max(1024),
    quality: qualitySchema,
    fileSizeMb: z.coerce.number().finite().positive().max(4096),
});

/**
 * @openapi
 * /api/offline/albums/{id}/download:
 *   post:
 *     summary: List an album's local tracks with their stream URLs
 *     description: >-
 *       For API clients that keep their own files and report them with
 *       POST /api/offline/tracks/{id}/complete. The server stores no job. A
 *       client that saves verified files uses POST /api/offline/tracks/{id}/prepare.
 *     tags: [Offline]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Album ID
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               quality:
 *                 type: string
 *                 enum: [original, high, medium, low]
 *                 description: Audio quality for download. Defaults to the playback quality in the user's settings.
 *     responses:
 *       200:
 *         description: Tracks with stream URLs and an estimated total size
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 albumId:
 *                   type: string
 *                 albumTitle:
 *                   type: string
 *                 artistName:
 *                   type: string
 *                 quality:
 *                   type: string
 *                   enum: [original, high, medium, low]
 *                 tracks:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       trackId:
 *                         type: string
 *                       title:
 *                         type: string
 *                       trackNo:
 *                         type: integer
 *                       duration:
 *                         type: integer
 *                         description: Seconds
 *                       streamUrl:
 *                         type: string
 *                         description: Path relative to /api. Streaming it records a play unless the client adds recordPlay=client.
 *                 estimatedSizeMb:
 *                   type: number
 *                   description: Estimate from an average file size for each quality
 *       400:
 *         description: Cache size limit exceeded or invalid request
 *       404:
 *         description: Album not found
 *       401:
 *         description: Not authenticated
 */
// POST /offline/albums/:id/download
router.post("/albums/:id/download", async (req, res) => {
    try {
        const userId = req.user!.id;
        const albumId = req.params.id;
        const { quality } = downloadAlbumSchema.parse(req.body);

        // Get user's default quality if not specified
        let selectedQuality: "original" | "high" | "medium" | "low" =
            quality || "medium";
        if (!quality) {
            const settings = await prisma.userSettings.findUnique({
                where: { userId },
            });
            selectedQuality =
                (settings?.playbackQuality as
                    "original" | "high" | "medium" | "low") || "medium";
        }

        // Get album with tracks
        const album = await prisma.album.findUnique({
            where: { id: albumId },
            include: {
                tracks: {
                    where: { ...TRACK_VISIBLE_WHERE, ...LOCAL_TRACK_WHERE },
                    orderBy: [{ discNo: "asc" }, { trackNo: "asc" }],
                },
                artist: {
                    select: {
                        name: true,
                    },
                },
            },
        });

        if (!album) {
            return res.status(404).json({ error: "Album not found" });
        }

        // Calculate total size estimate
        const avgSizeMb: Record<string, number> = {
            original: 30, // FLAC
            high: 10, // MP3 320
            medium: 6, // MP3 192
            low: 4, // MP3 128
        };

        const estimatedSizeMb =
            album.tracks.length * avgSizeMb[selectedQuality];

        // Check user's cache limit
        const settings = await prisma.userSettings.findUnique({
            where: { userId },
        });

        if (settings) {
            const currentCacheSize = await prisma.cachedTrack.aggregate({
                where: { userId },
                _sum: { fileSizeMb: true },
            });

            const currentSize = currentCacheSize._sum.fileSizeMb || 0;

            if (currentSize + estimatedSizeMb > settings.maxCacheSizeMb) {
                return res.status(400).json({
                    error: "Cache size limit exceeded",
                    currentSize,
                    maxSize: settings.maxCacheSizeMb,
                    needed: estimatedSizeMb,
                });
            }
        }

        // The API client fetches the tracks. The server keeps no job.
        const downloadJob = {
            albumId: album.id,
            albumTitle: album.title,
            artistName: album.artist.name,
            quality: selectedQuality,
            tracks: album.tracks.map((track) => ({
                trackId: track.id,
                title: track.title,
                trackNo: track.trackNo,
                duration: track.duration,
                streamUrl: `/library/tracks/${track.id}/stream?quality=${selectedQuality}`,
            })),
            estimatedSizeMb,
        };

        res.json(downloadJob);
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        logger.error("Create download job error:", error);
        res.status(500).json({ error: "Failed to create download job" });
    }
});

/**
 * @openapi
 * /api/offline/tracks/{id}/complete:
 *   post:
 *     summary: Record that an API client keeps a track file
 *     description: >-
 *       Creates or updates one record for the user, track and quality. The
 *       record does not name a device, so clients on two devices share it.
 *     tags: [Offline]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Track ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - localPath
 *               - quality
 *               - fileSizeMb
 *             properties:
 *               localPath:
 *                 type: string
 *                 minLength: 1
 *                 maxLength: 1024
 *                 description: Local file path on device
 *               quality:
 *                 type: string
 *                 enum: [original, high, medium, low]
 *                 description: Audio quality of the cached file
 *               fileSizeMb:
 *                 type: number
 *                 exclusiveMinimum: 0
 *                 maximum: 4096
 *                 description: File size in megabytes
 *     responses:
 *       200:
 *         description: Cached track record created or updated
 *       400:
 *         description: Invalid request
 *       404:
 *         description: Track not found or not stored on this server
 *       401:
 *         description: Not authenticated
 */
// POST /offline/tracks/:id/complete (called by API clients after a download)
router.post("/tracks/:id/complete", async (req, res) => {
    try {
        const userId = req.user!.id;
        const trackId = req.params.id;
        const { localPath, quality, fileSizeMb } = completeTrackSchema.parse(
            req.body,
        );
        const track = await prisma.track.findFirst({
            where: {
                id: trackId,
                ...TRACK_VISIBLE_WHERE,
                ...LOCAL_TRACK_WHERE,
            },
            select: { id: true },
        });
        if (!track) {
            return res.status(404).json({ error: "Track not found" });
        }

        const cachedTrack = await prisma.cachedTrack.upsert({
            where: {
                userId_trackId_quality: {
                    userId,
                    trackId,
                    quality,
                },
            },
            create: {
                userId,
                trackId,
                localPath,
                quality,
                fileSizeMb,
            },
            update: {
                localPath,
                fileSizeMb,
                lastAccessedAt: new Date(),
            },
        });

        res.json(cachedTrack);
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        logger.error("Complete track download error:", error);
        res.status(500).json({ error: "Failed to complete download" });
    }
});

function loadCachedTracks(userId: string) {
    return prisma.cachedTrack.findMany({
        where: { userId },
        include: { track: { include: PLAYBACK_TRACK_INCLUDE } },
    });
}

type CachedTrack = Awaited<ReturnType<typeof loadCachedTracks>>[number];

function formatCachedTrack(cached: CachedTrack) {
    return {
        ...withNumericFileSize(cached.track),
        cachedPath: cached.localPath,
        cachedQuality: cached.quality,
        cachedSizeMb: cached.fileSizeMb,
    };
}

type CachedAlbum = {
    album: CachedTrack["track"]["album"];
    cachedTracks: ReturnType<typeof formatCachedTrack>[];
    totalSizeMb: number;
};

function groupCachedAlbums(cachedTracks: readonly CachedTrack[]) {
    const albums = new Map<string, CachedAlbum>();
    for (const cached of cachedTracks) {
        if (cached.track.removedAt !== null) continue;
        const { album } = cached.track;
        const entry: CachedAlbum = albums.get(album.id) ?? {
            album,
            cachedTracks: [],
            totalSizeMb: 0,
        };
        entry.cachedTracks.push(formatCachedTrack(cached));
        entry.totalSizeMb += cached.fileSizeMb;
        albums.set(album.id, entry);
    }
    return Array.from(
        albums.values(),
        ({ album, cachedTracks, totalSizeMb }) => ({
            ...album,
            cachedTracks,
            totalSizeMb,
        }),
    );
}

/**
 * @openapi
 * /api/offline/albums:
 *   get:
 *     summary: List the albums that API clients reported as kept
 *     description: >-
 *       Lists the user's records from POST /api/offline/tracks/{id}/complete.
 *       It does not list music saved by the web app, which keeps its index on
 *       the device. The call deletes records of tracks removed from the library.
 *     tags: [Offline]
 *     responses:
 *       200:
 *         description: Albums with their recorded tracks and sizes
 *       401:
 *         description: Not authenticated
 */
// GET /offline/albums
router.get("/albums", async (req, res) => {
    try {
        const userId = req.user!.id;

        const cachedTracks = await loadCachedTracks(userId);
        const removedCachedTracks = cachedTracks.filter(
            (cached) => cached.track.removedAt !== null,
        );
        if (removedCachedTracks.length > 0) {
            await prisma.cachedTrack.deleteMany({
                where: {
                    id: { in: removedCachedTracks.map((cached) => cached.id) },
                    userId,
                },
            });
        }
        res.json(groupCachedAlbums(cachedTracks));
    } catch (error) {
        logger.error("Get cached albums error:", error);
        res.status(500).json({ error: "Failed to get cached albums" });
    }
});

/**
 * @openapi
 * /api/offline/albums/{id}:
 *   delete:
 *     summary: Delete an album's records of files kept by API clients
 *     description: Deletes server records only. It deletes no file on any device.
 *     tags: [Offline]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Album ID
 *     responses:
 *       200:
 *         description: Records deleted, with the number of deleted records
 *       401:
 *         description: Not authenticated
 */
// DELETE /offline/albums/:id
router.delete("/albums/:id", async (req, res) => {
    try {
        const userId = req.user!.id;
        const albumId = req.params.id;

        // Get all cached tracks for this album
        const cachedTracks = await prisma.cachedTrack.findMany({
            where: {
                userId,
                track: {
                    albumId,
                },
            },
        });

        // Delete all cached tracks for this album
        await prisma.cachedTrack.deleteMany({
            where: {
                userId,
                track: {
                    albumId,
                },
            },
        });

        res.json({
            message: "Album removed from cache",
            deletedCount: cachedTracks.length,
        });
    } catch (error) {
        logger.error("Delete cached album error:", error);
        res.status(500).json({ error: "Failed to delete cached album" });
    }
});

/**
 * @openapi
 * /api/offline/stats:
 *   get:
 *     summary: Get totals of the files that API clients reported
 *     description: Adds up the sizes that clients sent. The web app does not report saved music here.
 *     tags: [Offline]
 *     responses:
 *       200:
 *         description: Reported size, configured limit and track count
 *       401:
 *         description: Not authenticated
 */
// GET /offline/stats
router.get("/stats", async (req, res) => {
    try {
        const userId = req.user!.id;

        const [settings, cacheStats] = await Promise.all([
            prisma.userSettings.findUnique({
                where: { userId },
            }),
            prisma.cachedTrack.aggregate({
                where: { userId },
                _sum: { fileSizeMb: true },
                _count: true,
            }),
        ]);

        const usedMb = cacheStats._sum.fileSizeMb || 0;
        const maxMb = settings?.maxCacheSizeMb || 5120;
        const trackCount = cacheStats._count || 0;

        res.json({
            usedMb,
            maxMb,
            availableMb: maxMb - usedMb,
            percentUsed: (usedMb / maxMb) * 100,
            trackCount,
        });
    } catch (error) {
        logger.error("Get cache stats error:", error);
        res.status(500).json({ error: "Failed to get cache stats" });
    }
});

export default router;
