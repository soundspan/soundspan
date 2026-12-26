import { Router, type Request, type Response } from "express";
import {
    requireAdmin,
    requireAuth,
    requireAuthOrToken,
} from "../../middleware/auth";
import { asyncHandler } from "../../middleware/asyncHandler";
import { prisma, Prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import path from "path";
import fs from "fs";
import { config } from "../../config";
import { dataCacheService } from "../../services/dataCache";
import {
    getMergedGenres,
    getArtistDisplaySummary,
} from "../../utils/metadataOverrides";
import { safeResolvePath } from "../../utils/safeResolvePath";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../../utils/routeErrorResponse";
import {
    DEFAULT_MY_LIKED_LIMIT,
    isLibraryDeletionEnabled,
    MAX_LIMIT,
    MY_LIKED_PLAYLIST_DESCRIPTION,
    MY_LIKED_PLAYLIST_ID,
    MY_LIKED_PLAYLIST_NAME,
    parseBooleanQueryParam,
} from "../../utils/libraryRouteSupport";
import {
    ALBUM_SORT_MAP,
    ARTIST_SORT_MAP,
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    TRACK_SORT_MAP,
    TRACK_VISIBLE_WHERE,
    isLibrarySurfaceAlbumLocation,
    parseLibraryBrowseOrigin,
    trackBrowseWhere,
} from "../../utils/librarySorting";
import {
    PersistedTrackDeletionPath,
    resolvePersistedTrackDeletionPath,
    isSafeRecursiveDeletionTarget,
    libraryDeletionLogger,
} from "../../utils/libraryDeletion";
import {
    loadDiscography,
    loadSimilarArtists,
    loadTopTracks,
    resolveArtistPageMbid,
} from "./artistPage";
import { findRouteNameMatch } from "../artistRouteName";
import { deleteArtistCatalogEntry } from "../../services/artistCatalogDeletion";
import { withFederatedTrackPlayback } from "../../services/federatedTrackPayload";
import { bumpSearchCacheVersion } from "../../services/searchCacheVersion";
import { readLibraryArtist } from "../../services/libraryArtistReads";
import { isRealArtistMbid } from "../../utils/musicIds";
import {
    formatRemoteAwareArtist,
    loadRemoteLibrarySet,
    mergeRemoteArtistWhere,
    shouldLoadRemoteLibrary,
} from "../../services/remoteLibrary";

/**
 * Router segments for artists routes registered at their mount positions.
 */
export const artistsListRouter = Router();
export const artistsDetailRouter = Router();
export const artistsDeletionRouter = Router();
/**
 * @openapi
 * /api/library/artists:
 *   get:
 *     summary: List artists in the library with pagination and filtering
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: query
 *         schema:
 *           type: string
 *         description: Search filter by artist name
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *         description: Number of artists to return
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *         description: Offset for pagination
 *       - in: query
 *         name: filter
 *         schema:
 *           type: string
 *           enum: [owned, discovery, remote, all]
 *           default: owned
 *         description: Filter by ownership type (remote = streaming-only artists)
 *       - in: query
 *         name: origin
 *         schema:
 *           type: string
 *           enum: [all, local, peers, remote]
 *           default: all
 *         description: Filter artists by local or federated track origin; remote is your liked TIDAL / YouTube Music tracks that are not in the library
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: Cursor ID for cursor-based pagination
 *       - in: query
 *         name: sortBy
 *         schema:
 *           type: string
 *           enum: [name, name-desc, tracks]
 *           default: name
 *         description: Sort order; tracks uses stored library track counts and does not include remote counts
 *     responses:
 *       200:
 *         description: Paginated list of artists
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 artists:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       source:
 *                         type: string
 *                         enum: [local, federated, remote]
 *                       remoteSources:
 *                         type: array
 *                         items:
 *                           type: string
 *                           enum: [tidal, youtube]
 *                 total:
 *                   type: integer
 *                 offset:
 *                   type: integer
 *                 limit:
 *                   type: integer
 *                 nextCursor:
 *                   type: string
 *                   nullable: true
 *       401:
 *         description: Not authenticated
 */
/**
 * Handles GET /api/library/artists.
 */
export async function handleGetArtists(req: Request, res: Response) {
    try {
        const {
            query = "",
            limit: limitParam = "50",
            offset: offsetParam = "0",
            filter = "owned",
            cursor,
            sortBy = "name",
            origin: originParam,
        } = req.query;
        const origin = parseLibraryBrowseOrigin(originParam);
        if (!origin) {
            return sendRouteError(res, 400, "Invalid library origin filter");
        }
        const browseTrackWhere = {
            ...TRACK_VISIBLE_WHERE,
            ...trackBrowseWhere(origin === "remote" ? "all" : origin),
        };
        const remoteLibrary = shouldLoadRemoteLibrary(origin, filter)
            ? await loadRemoteLibrarySet(req.user?.id)
            : null;
        const remoteArtistIds = remoteLibrary
            ? [...remoteLibrary.byArtistId.keys()]
            : [];

        const limit = Math.min(
            parseInt(limitParam as string, 10) || 50,
            MAX_LIMIT,
        );
        const offset = parseInt(offsetParam as string, 10) || 0;

        const orderBy = ARTIST_SORT_MAP[sortBy as string] ?? {
            name: "asc" as const,
        };

        const countsReady =
            origin !== "peers" &&
            origin !== "remote" &&
            (await prisma.artist.count({
                where: { countsLastUpdated: { not: null } },
            })) > 0;

        let where: Prisma.ArtistWhereInput = {};

        if (origin === "remote") {
            where.id = { in: remoteArtistIds };
        } else if (origin === "peers") {
            where.albums = {
                some: { tracks: { some: browseTrackWhere } },
            };
        } else if (countsReady) {
            if (filter === "owned") {
                where.OR = [
                    { libraryAlbumCount: { gt: 0 } },
                    { ownedAlbums: { some: {} } },
                    ...(origin === "all" ? [{ peerId: { not: null } }] : []),
                ];
            } else if (filter === "discovery") {
                where.discoveryAlbumCount = { gt: 0 };
                where.libraryAlbumCount = 0;
            } else if (filter === "remote") {
                where.remoteTrackCount = { gt: 0 };
                where.libraryAlbumCount = 0;
                where.discoveryAlbumCount = 0;
            } else {
                // "all" — include library, discovery, and remote-only artists
                where.OR = [
                    { libraryAlbumCount: { gt: 0 } },
                    { discoveryAlbumCount: { gt: 0 } },
                    { remoteTrackCount: { gt: 0 } },
                    ...(origin === "all" ? [{ peerId: { not: null } }] : []),
                ];
            }
        } else {
            if (filter === "owned") {
                where.OR = [
                    {
                        albums: {
                            some: {
                                location: "LIBRARY",
                                tracks: { some: browseTrackWhere },
                            },
                        },
                    },
                    { ownedAlbums: { some: {} } },
                ];
                if (origin === "all") {
                    where.OR.push({
                        albums: {
                            some: {
                                location: "FEDERATED",
                                tracks: { some: browseTrackWhere },
                            },
                        },
                    });
                }
            } else if (filter === "discovery") {
                where.albums = {
                    some: {
                        location: "DISCOVER",
                        tracks: { some: browseTrackWhere },
                    },
                };
                where.NOT = {
                    albums: {
                        some: {
                            location: "LIBRARY",
                            tracks: { some: browseTrackWhere },
                        },
                    },
                };
            } else if (filter === "remote") {
                where.OR = [
                    { tracksTidal: { some: {} } },
                    { tracksYtMusic: { some: {} } },
                ];
                where.NOT = {
                    albums: {
                        some: { tracks: { some: browseTrackWhere } },
                    },
                };
            } else {
                // "all" — include library, discovery, and remote-only
                where.OR = [
                    {
                        albums: {
                            some: { tracks: { some: browseTrackWhere } },
                        },
                    },
                    { tracksTidal: { some: {} } },
                    { tracksYtMusic: { some: {} } },
                ];
            }
        }

        where = mergeRemoteArtistWhere(where, origin, remoteArtistIds);

        if (query) {
            where.name = { contains: query as string, mode: "insensitive" };
        }

        const [artists, total] = await prisma.$transaction(
            async (tx) => {
                // Build findMany args - cursor or offset pagination
                const findManyArgs = {
                    where,
                    take: limit,
                    orderBy,
                    select: {
                        id: true,
                        mbid: true,
                        name: true,
                        heroUrl: true,
                        userHeroUrl: true,
                        libraryAlbumCount: true,
                        discoveryAlbumCount: true,
                        totalTrackCount: true,
                        remoteTrackCount: true,
                        peerId: true,
                        federationPeer: {
                            select: {
                                id: true,
                                name: true,
                                outboundStatus: true,
                            },
                        },
                    },
                    cursor: cursor ? { id: cursor as string } : undefined,
                    skip: cursor ? 1 : offset,
                } satisfies Prisma.ArtistFindManyArgs;

                return Promise.all([
                    tx.artist.findMany(findManyArgs),
                    tx.artist.count({ where }),
                ]);
            },
            { timeout: 30000 }, // 30 second timeout as safety net
        );

        // Use DataCacheService for batch image lookup (DB + Redis, no API calls for lists)
        const imageMap = await dataCacheService.getArtistImagesBatch(
            artists.map((a) => ({
                id: a.id,
                heroUrl: a.heroUrl,
                userHeroUrl: a.userHeroUrl,
            })),
        );

        const artistsWithImages = artists.map((artist) => {
            const coverArt = imageMap.get(artist.id) || artist.heroUrl || null;
            return formatRemoteAwareArtist(artist, coverArt, {
                countsReady,
                filter,
                origin,
                remoteStats: remoteLibrary?.byArtistId.get(artist.id),
            });
        });

        // Include cursor for next page (last artist ID)
        const nextCursor =
            artists.length === limit ? artists[artists.length - 1].id : null;

        res.json({
            artists: artistsWithImages,
            total,
            offset,
            limit,
            nextCursor, // For cursor-based pagination
        });
    } catch (error: any) {
        logger.error("[Library] Get artists error:", error?.message || error);
        logger.error("[Library] Stack:", error?.stack);
        res.status(500).json({
            error: "Failed to fetch artists",
        });
    }
}

artistsListRouter.get("/artists", handleGetArtists);

/**
 * @openapi
 * /api/library/artists/{id}:
 *   get:
 *     summary: Get detailed artist information including discography and similar artists
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Artist ID, name, or MusicBrainz ID
 *       - in: query
 *         name: includeDiscography
 *         schema:
 *           type: boolean
 *           default: true
 *         description: Include full discography from MusicBrainz
 *       - in: query
 *         name: includeTopTracks
 *         schema:
 *           type: boolean
 *           default: true
 *         description: Include top tracks from Last.fm
 *       - in: query
 *         name: includeSimilarArtists
 *         schema:
 *           type: boolean
 *           default: true
 *         description: Include similar artists
 *     responses:
 *       200:
 *         description: Artist details with albums, top tracks, and similar artists
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 albums:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       source:
 *                         type: string
 *                         enum: [database, musicbrainz, remote]
 *                       remoteSources:
 *                         type: array
 *                         items:
 *                           type: string
 *                           enum: [tidal, youtube]
 *                       provenanceSource:
 *                         type: string
 *                         enum: [local, federated, remote]
 *       404:
 *         description: Artist not found
 *       401:
 *         description: Not authenticated
 */
// GET /library/artists/:id
/**
 * Handles GET /api/library/artists/:id.
 */
export async function handleGetArtist(
    req: Request<{ id: string }>,
    res: Response,
) {
    const idParam = req.params.id;
    const includeDiscography = parseBooleanQueryParam(
        req.query.includeDiscography,
        true,
    );
    const includeTopTracks = parseBooleanQueryParam(
        req.query.includeTopTracks,
        true,
    );
    const includeSimilarArtists = parseBooleanQueryParam(
        req.query.includeSimilarArtists,
        true,
    );
    const shouldResolveMbid =
        includeDiscography || includeTopTracks || includeSimilarArtists;
    const artist = await findRouteNameMatch(idParam, (name) =>
        readLibraryArtist({
            lookup: { id: idParam, name, mbid: idParam },
            albumLocations: LIBRARY_SURFACE_ALBUM_LOCATIONS,
            likedRemoteAlbumsUserId: req.user?.id,
            requireVisibleAlbum: false,
            albumOrder: "year",
            maxTracksPerAlbum: 10,
        }),
    );

    if (!artist) {
        return sendRouteError(res, 404, "Artist not found");
    }
    const hasRemoteAlbums = artist.albums.some(
        (album) => album.location === "REMOTE",
    );
    const remoteLibrary = hasRemoteAlbums
        ? await loadRemoteLibrarySet(req.user?.id, { artistId: artist.id })
        : null;

    const ownedRgMbids = new Set(artist.ownedAlbums.map((o) => o.rgMbid));

    const effectiveMbid = shouldResolveMbid
        ? await resolveArtistPageMbid(artist)
        : artist.mbid;

    const dbAlbums = artist.albums
        .filter(
            (album) =>
                isLibrarySurfaceAlbumLocation(album.location) &&
                (album.location !== "REMOTE" ||
                    remoteLibrary?.byAlbumId.has(album.id)),
        )
        .map((album) => ({
            ...album,
            tracks: album.tracks.map(({ federationPeer, ...track }) =>
                withFederatedTrackPlayback(track, federationPeer),
            ),
            owned:
                album.location === "LIBRARY" || ownedRgMbids.has(album.rgMbid),
            coverArt: album.coverUrl,
            source:
                album.location === "REMOTE"
                    ? ("remote" as const)
                    : ("database" as const),
            ...(album.location === "REMOTE"
                ? {
                      remoteSources:
                          remoteLibrary?.byAlbumId.get(album.id) ?? [],
                  }
                : {}),
            provenanceSource:
                album.location === "FEDERATED"
                    ? "federated"
                    : album.location === "REMOTE"
                      ? "remote"
                      : "local",
            peer: album.federationPeer
                ? {
                      id: album.federationPeer.id,
                      name: album.federationPeer.name,
                      online: album.federationPeer.outboundStatus === "ACTIVE",
                  }
                : undefined,
        }));

    logger.debug(
        `[Artist] Found ${dbAlbums.length} visible albums from database`,
    );

    const { albums: albumsWithOwnership, isComplete: discographyComplete } =
        includeDiscography
            ? await loadDiscography(artist, effectiveMbid, dbAlbums)
            : { albums: dbAlbums, isComplete: true };

    const topTracks = includeTopTracks
        ? await loadTopTracks(artist, effectiveMbid, req.user!.id)
        : [];

    const heroUrl =
        includeDiscography || includeTopTracks || includeSimilarArtists
            ? await dataCacheService.getArtistImage(
                  artist.id,
                  artist.name,
                  effectiveMbid,
              )
            : (artist.userHeroUrl ?? artist.heroUrl ?? null);

    const similarArtists = includeSimilarArtists
        ? await loadSimilarArtists(artist, effectiveMbid)
        : [];

    const { federationPeer, ...artistFields } = artist;
    res.json({
        ...artistFields,
        source: artist.peerId ? "federated" : "local",
        peer: federationPeer
            ? {
                  id: federationPeer.id,
                  name: federationPeer.name,
                  online: federationPeer.outboundStatus === "ACTIVE",
              }
            : undefined,
        coverArt: heroUrl, // Use fetched hero image (falls back to artist.heroUrl)
        bio: getArtistDisplaySummary(artist),
        genres: getMergedGenres(artist),
        albums: albumsWithOwnership,
        topTracks,
        similarArtists,
        discographyComplete,
    });
}

artistsDetailRouter.get("/artists/:id", asyncHandler(handleGetArtist));

/**
 * @openapi
 * /api/library/artists/{id}:
 *   delete:
 *     summary: Delete an artist and all their albums/tracks from the library and filesystem
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Artist ID
 *     responses:
 *       200:
 *         description: Artist deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 deletedFiles:
 *                   type: integer
 *                 lidarrDeleted:
 *                   type: boolean
 *                 lidarrError:
 *                   type: string
 *                   nullable: true
 *       403:
 *         description: Library deletion is disabled or not admin
 *       404:
 *         description: Artist not found
 *       401:
 *         description: Not authenticated
 */
// DELETE /library/artists/:id
/**
 * Handles DELETE /api/library/artists/:id.
 */
export async function handleDeleteArtist(
    req: Request<{ id: string }>,
    res: Response,
) {
    try {
        const deletionsEnabled = await isLibraryDeletionEnabled();
        if (!deletionsEnabled) {
            return res.status(403).json({
                error: "Library deletion is disabled in admin settings",
            });
        }

        const artist = await prisma.artist.findUnique({
            where: { id: req.params.id },
            include: {
                albums: {
                    include: {
                        tracks: true,
                    },
                },
            },
        });

        if (!artist) {
            return sendRouteError(res, 404, "Artist not found");
        }

        // Delete all track files and collect actual artist folders from file paths
        let deletedFiles = 0;
        const artistFoldersToDelete = new Set<string>();

        for (const album of artist.albums) {
            for (const track of album.tracks) {
                if (track.filePath) {
                    const deletionPath = resolvePersistedTrackDeletionPath(
                        track.filePath,
                    );
                    if (!deletionPath) {
                        libraryDeletionLogger.warn(
                            "Skipped unsafe persisted artist track path",
                        );
                    } else {
                        try {
                            if (fs.existsSync(deletionPath.absolutePath)) {
                                fs.unlinkSync(deletionPath.absolutePath);
                                deletedFiles++;

                                // Path format: Soulseek/Artist/Album/Track.mp3 OR Artist/Album/Track.mp3
                                const artistPathParts =
                                    deletionPath.pathParts[0].toLowerCase() ===
                                    "soulseek"
                                        ? deletionPath.pathParts.slice(0, 2)
                                        : deletionPath.pathParts.slice(0, 1);
                                const artistFolder = safeResolvePath(
                                    config.music.musicPath,
                                    artistPathParts.join("/"),
                                );
                                if (artistFolder) {
                                    artistFoldersToDelete.add(artistFolder);
                                }
                            }
                        } catch (err) {
                            libraryDeletionLogger.warn(
                                "Could not delete artist track file",
                                { error: err },
                            );
                        }
                    }
                }
            }
        }

        // Delete artist folders based on actual file paths, not database name
        for (const artistFolder of artistFoldersToDelete) {
            if (!isSafeRecursiveDeletionTarget(artistFolder)) {
                libraryDeletionLogger.warn(
                    "Skipped unsafe recursive artist folder target",
                );
                continue;
            }
            try {
                if (fs.existsSync(artistFolder)) {
                    logger.debug(
                        `[DELETE] Attempting to delete folder: ${artistFolder}`,
                    );

                    // Always try recursive delete with force
                    fs.rmSync(artistFolder, {
                        recursive: true,
                        force: true,
                    });
                    logger.debug(
                        `[DELETE] Successfully deleted artist folder: ${artistFolder}`,
                    );
                }
            } catch (err: any) {
                logger.error(
                    `[DELETE] Failed to delete artist folder ${artistFolder}:`,
                    err?.message || err,
                );

                // Try alternative: delete contents first, then folder
                try {
                    const files = fs.readdirSync(artistFolder);
                    for (const file of files) {
                        const filePath = safeResolvePath(artistFolder, file);
                        if (!filePath) {
                            continue;
                        }
                        try {
                            const stat = fs.statSync(filePath);
                            if (stat.isDirectory()) {
                                fs.rmSync(filePath, {
                                    recursive: true,
                                    force: true,
                                });
                            } else {
                                fs.unlinkSync(filePath);
                            }
                            logger.debug(`[DELETE] Deleted: ${filePath}`);
                        } catch (fileErr: any) {
                            logger.error(
                                `[DELETE] Could not delete ${filePath}:`,
                                fileErr?.message,
                            );
                        }
                    }
                    // Try deleting the now-empty folder
                    fs.rmdirSync(artistFolder);
                    logger.debug(
                        `[DELETE] Deleted artist folder after manual cleanup: ${artistFolder}`,
                    );
                } catch (cleanupErr: any) {
                    logger.error(
                        `[DELETE] Cleanup also failed for ${artistFolder}:`,
                        cleanupErr?.message,
                    );
                }
            }
        }

        // Also try deleting from common music folder paths (in case tracks weren't indexed)
        const commonPaths = [
            safeResolvePath(config.music.musicPath, artist.name),
            safeResolvePath(
                config.music.musicPath,
                path.join("Soulseek", artist.name),
            ),
            safeResolvePath(
                config.music.musicPath,
                path.join("discovery", artist.name),
            ),
        ].filter((candidatePath): candidatePath is string =>
            Boolean(candidatePath),
        );

        for (const commonPath of commonPaths) {
            if (
                isSafeRecursiveDeletionTarget(commonPath) &&
                fs.existsSync(commonPath) &&
                !artistFoldersToDelete.has(commonPath)
            ) {
                try {
                    fs.rmSync(commonPath, { recursive: true, force: true });
                    logger.debug(
                        `[DELETE] Deleted additional artist folder: ${commonPath}`,
                    );
                } catch (err: any) {
                    logger.error(
                        `[DELETE] Could not delete ${commonPath}:`,
                        err?.message,
                    );
                }
            }
        }

        // Delete from Lidarr if connected and artist has MBID
        let lidarrDeleted = false;
        let lidarrError: string | null = null;
        if (isRealArtistMbid(artist.mbid)) {
            try {
                const { lidarrService } = await import("../../services/lidarr");
                const lidarrResult = await lidarrService.deleteArtist(
                    artist.mbid,
                    true,
                );
                if (lidarrResult.success) {
                    logger.debug(`[DELETE] Lidarr: ${lidarrResult.message}`);
                    lidarrDeleted = true;
                } else {
                    logger.warn(
                        `[DELETE] Lidarr deletion note: ${lidarrResult.message}`,
                    );
                    lidarrError = lidarrResult.message;
                }
            } catch (err: any) {
                logger.warn(
                    "[DELETE] Could not delete from Lidarr:",
                    err?.message || err,
                );
                lidarrError = err?.message || "Unknown error";
            }
        }

        // Explicitly delete OwnedAlbum records first (should cascade, but being safe)
        try {
            await prisma.ownedAlbum.deleteMany({
                where: { artistId: artist.id },
            });
        } catch (err) {
            logger.warn("[DELETE] Could not delete OwnedAlbum records:", err);
        }

        // Delete from database (cascade will delete albums and tracks)
        logger.debug(
            `[DELETE] Deleting artist from database: ${artist.name} (${artist.id})`,
        );
        await deleteArtistCatalogEntry(artist.id);
        await bumpSearchCacheVersion();

        logger.debug(
            `[DELETE] Successfully deleted artist: ${
                artist.name
            } (${deletedFiles} files${
                lidarrDeleted ? ", removed from Lidarr" : ""
            })`,
        );

        res.json({
            message: "Artist deleted successfully",
            deletedFiles,
            lidarrDeleted,
            lidarrError,
        });
    } catch (error: any) {
        logger.error("Delete artist error:", error?.message || error);
        logger.error("Delete artist stack:", error?.stack);
        res.status(500).json({
            error: "Failed to delete artist",
        });
    }
}

artistsDeletionRouter.delete<{ id: string }>(
    "/artists/:id",
    requireAdmin,
    handleDeleteArtist,
);
