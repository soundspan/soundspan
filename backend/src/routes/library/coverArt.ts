import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import { prisma, Prisma } from "../../utils/db";
import { redisClient } from "../../utils/redis";
import { logger } from "../../utils/logger";
import crypto from "crypto";
import path from "path";
import { coverArtService } from "../../services/coverArt";
import { resolveAlbumCover } from "../../services/metadata/albumCoverResolver";
import { extractColorsFromImage } from "../../utils/colorExtractor";
import {
    fetchExternalImage,
    normalizeExternalImageUrl,
    type ExternalImageResult,
} from "../../services/imageProxy";
import {
    negotiateCoverArtFormat,
    resizeCoverArt,
    snapCoverArtSize,
} from "../../services/coverArtResize";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../../utils/routeErrorResponse";
import {
    getAlbumIdFromNativeCoverPath,
    persistHealedAlbumCover,
    resolveNativeCoverCacheHit,
    tryHealMissingNativeAlbumCover,
    coversBaseDir,
} from "../../services/nativeCoverHealing";
import { sendFileFromRoot } from "../../utils/sendFileFromRoot";
import { proxyFederatedCover } from "../../services/federationCoverProxy";
import { config } from "../../config";
import {
    ALBUM_COVER_CACHE_CONTROL,
    applyCoverArtCorsHeaders,
    buildCoverArtCorsHeaders,
    COVER_ART_IMAGE_CACHE_CONTROL,
    COVER_ART_IMAGE_CACHE_TTL_SECONDS,
    COVER_ART_NOT_FOUND_CACHE_TTL_SECONDS,
    sendAudiobookCover,
    trySendResizedNativeCover,
} from "../../utils/libraryCoverArt";
import { ownCoverPath } from "../../utils/ownCoverPath";
import { normalizeRouteName } from "../routeParamName";
import { rgMbidKind } from "../../utils/musicIds";
import { isLibrarySurfaceAlbumLocation } from "../../utils/librarySorting";

const coverAlbumSelect = {
    id: true,
    title: true,
    rgMbid: true,
    coverUrl: true,
    location: true,
    peerId: true,
    remoteId: true,
    federationPeer: {
        select: {
            id: true,
            baseUrl: true,
            outboundToken: true,
            outboundStatus: true,
        },
    },
    artist: { select: { name: true } },
} satisfies Prisma.AlbumSelect;

function isDirectCoverResource(id: string): boolean {
    return (
        id.startsWith("native:") ||
        id.startsWith("audiobook__") ||
        id.startsWith("http://") ||
        id.startsWith("https://")
    );
}

async function findCoverAlbum(id: string) {
    const album = await prisma.album.findUnique({
        where: { id },
        select: coverAlbumSelect,
    });
    return album && isLibrarySurfaceAlbumLocation(album.location)
        ? album
        : null;
}

type CoverAlbum = Prisma.AlbumGetPayload<{ select: typeof coverAlbumSelect }>;

async function tryProxyFederatedAlbumCover(
    req: Request,
    res: Response,
    album: CoverAlbum,
): Promise<boolean> {
    if (
        album.location !== "FEDERATED" ||
        !config.features.federation ||
        !album.remoteId ||
        album.federationPeer?.outboundStatus !== "ACTIVE" ||
        !album.federationPeer.baseUrl ||
        !album.federationPeer.outboundToken
    ) {
        return false;
    }

    try {
        return await proxyFederatedCover({
            req,
            res,
            peer: album.federationPeer,
            remoteId: album.remoteId,
        });
    } catch (error: unknown) {
        logger.warn("Federated cover proxy failed", { error });
        return false;
    }
}

async function resolveCoverId(raw: string) {
    const [routeId, legacyId] = normalizeRouteName(raw);
    if (isDirectCoverResource(routeId)) {
        return { id: routeId, album: null };
    }

    const album = await findCoverAlbum(routeId);
    if (album || !legacyId) {
        return { id: routeId, album };
    }
    if (isDirectCoverResource(legacyId)) {
        return { id: legacyId, album: null };
    }

    const legacyAlbum = await findCoverAlbum(legacyId);
    return legacyAlbum
        ? { id: legacyId, album: legacyAlbum }
        : { id: routeId, album: null };
}

/**
 * Router segment for coverArt routes registered at this position.
 */
export const coverArtRouter = Router();
/**
 * @openapi
 * /api/library/cover-art/{id}:
 *   get:
 *     summary: Proxy and cache album cover art images
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: false
 *         schema:
 *           type: string
 *         description: Album ID, cover URL, native cover path, or audiobook cover path
 *       - in: query
 *         name: url
 *         schema:
 *           type: string
 *         description: Full cover art URL (alternative to path parameter)
 *       - in: query
 *         name: size
 *         schema:
 *           type: string
 *         description: >
 *           Requested image size in pixels. Snapped to the allowlist
 *           (64, 128, 192, 320, 512, 768); images are downscaled
 *           server-side (never upscaled) and served as webp when the
 *           Accept header includes image/webp. Omit to receive the
 *           original image.
 *     responses:
 *       200:
 *         description: Cover art image binary
 *         content:
 *           image/jpeg:
 *             schema:
 *               type: string
 *               format: binary
 *       304:
 *         description: Not modified (client cache is current)
 *       400:
 *         description: Invalid cover art URL
 *       404:
 *         description: Cover art not found
 *       401:
 *         description: Not authenticated
 */
// GET /library/cover-art/:id?size= or GET /library/cover-art?url=&size=
// Apply lenient image limiter (500 req/min) instead of general API limiter (100 req/15min)
// Express 5 (path-to-regexp v8) replaced the ":id?" optional-param syntax with
// braces: "{/:id}" matches both /cover-art and /cover-art/:id.
/**
 * Handles GET /api/library/cover-art{/:id}.
 */
export async function handleGetCoverArt(
    req: Request<{ id?: string }>,
    res: Response,
) {
    const { url } = req.query;
    if (url) {
        const reference = String(Array.isArray(url) ? url[0] : url);
        return serveCoverReference({ req, res }, reference);
    }

    const coverId = req.params.id;
    if (!coverId) {
        return res.status(400).json({ error: "No cover ID or URL provided" });
    }

    const { id, album } = await resolveCoverId(coverId);
    return isDirectCoverResource(id)
        ? serveCoverReference({ req, res }, id)
        : serveAlbumCover(req, res, album);
}

/** One cover request. An album id sets its own browser cache policy. */
interface CoverReply {
    req: Request;
    res: Response;
    cacheControl?: string;
}

/**
 * Serves a stored cover reference: an audiobook path, a native file or the
 * URL of another host. The picture is part of this response, because an image
 * element cannot sign in again after a redirect, federation peers follow no
 * redirects, and the browser policy blocks other hosts.
 */
async function serveCoverReference(reply: CoverReply, reference: string) {
    const { req, res } = reply;
    if (reference.startsWith("audiobook__")) {
        const audiobookPath = reference.replace("audiobook__", "");
        return sendAudiobookCover(req, res, audiobookPath);
    }
    if (reference.startsWith("native:")) {
        return serveNativeCover(reply, reference.replace("native:", ""));
    }
    return serveExternalCover(reply, reference);
}

/** Records the canonical path when a legacy native path found the file. */
function backfillCanonicalCover(
    nativePath: string,
    canonicalNativePath: string,
): void {
    if (canonicalNativePath === nativePath) return;

    const canonicalAlbumId = getAlbumIdFromNativeCoverPath(canonicalNativePath);
    /* istanbul ignore else -- native cache hit candidates always normalize to file-name ids */
    if (canonicalAlbumId) {
        void persistHealedAlbumCover(
            canonicalAlbumId,
            `native:${canonicalNativePath}`,
        ).catch((error) => {
            logger.warn(
                `[COVER-ART] Failed to backfill canonical native path for album ${canonicalAlbumId}:`,
                error,
            );
        });
    }
    logger.debug(
        `[COVER-ART] Resolved legacy native cover path ${nativePath} -> ${canonicalNativePath}`,
    );
}

async function serveNativeCover(reply: CoverReply, nativePath: string) {
    const { req, res, cacheControl = COVER_ART_IMAGE_CACHE_CONTROL } = reply;
    const nativeCacheHit = resolveNativeCoverCacheHit(nativePath);
    if (!nativeCacheHit) return serveHealedCover(req, res, nativePath);

    const { cachePath, resolvedNativePath } = nativeCacheHit;
    backfillCanonicalCover(nativePath, resolvedNativePath);
    logger.debug(`[COVER-ART] Serving native cover: ${cachePath}`);
    if (await trySendResizedNativeCover(req, res, cachePath, cacheControl)) {
        return;
    }

    return sendFileFromRoot(res, cachePath, coversBaseDir(), {
        headers: {
            "Content-Type": "image/jpeg", // Assume JPEG for now
            "Cache-Control": cacheControl,
            ...buildCoverArtCorsHeaders(req.headers.origin),
        },
    });
}

/** Restores a native cover whose file is missing. */
async function serveHealedCover(
    req: Request,
    res: Response,
    nativePath: string,
) {
    logger.warn(
        `[COVER-ART] Native cover not found: ${nativePath}, trying Deezer fallback`,
    );
    let healedCover: string | null = null;
    try {
        healedCover = await tryHealMissingNativeAlbumCover(nativePath);
    } catch (error) {
        logger.error(
            `[COVER-ART] Failed to fetch Deezer fallback for native path ${nativePath}:`,
            error,
        );
    }
    if (!healedCover) return sendRouteError(res, 404, "Cover art not found");
    return res.redirect(ownCoverPath(req.query, healedCover));
}

async function serveFederatedCover(
    req: Request,
    res: Response,
    album: CoverAlbum,
) {
    if (await tryProxyFederatedAlbumCover(req, res, album)) return;
    return sendRouteError(res, 404, "Cover art not found");
}

function isMissingNativeCover(coverUrl: string): boolean {
    return (
        coverUrl.startsWith("native:") &&
        !resolveNativeCoverCacheHit(coverUrl.slice("native:".length))
    );
}

/** True when only the peer can deliver the picture. */
function isPeerHeldCover(album: CoverAlbum): boolean {
    return (
        album.location === "FEDERATED" &&
        (!album.coverUrl || isMissingNativeCover(album.coverUrl))
    );
}

/** Returns the stored cover, after restoring its file when that is missing. */
async function findStoredAlbumCover(
    albumId: string,
    coverUrl: string,
): Promise<string | null> {
    if (!isMissingNativeCover(coverUrl)) return coverUrl;
    try {
        await tryHealMissingNativeAlbumCover(coverUrl.slice("native:".length));
        // Restoring records the cover that the album has now.
        const restored = (await findCoverAlbum(albumId))?.coverUrl;
        return restored && !isMissingNativeCover(restored) ? restored : null;
    } catch (error) {
        logger.error(
            `[COVER-ART] Failed to restore the cover of album ${albumId}:`,
            error,
        );
        return null;
    }
}

async function serveAlbumCover(
    req: Request,
    res: Response,
    album: CoverAlbum | null,
) {
    if (!album) return sendRouteError(res, 404, "Album not found");
    if (isPeerHeldCover(album)) return serveFederatedCover(req, res, album);

    const coverUrl = album.coverUrl
        ? await findStoredAlbumCover(album.id, album.coverUrl)
        : await findMissingAlbumCover(album);
    if (!coverUrl) return sendRouteError(res, 404, "Cover art not found");
    return serveCoverReference(
        { req, res, cacheControl: ALBUM_COVER_CACHE_CONTROL },
        coverUrl,
    );
}

/** Looks up and records the cover of an album that has none yet. */
async function findMissingAlbumCover(
    album: CoverAlbum,
): Promise<string | null> {
    // Clear stale NOT_FOUND cache so retry uses improved matching
    if (album.rgMbid && rgMbidKind(album.rgMbid) === "musicbrainz") {
        await coverArtService.clearNotFoundCache(album.rgMbid);
    }
    if (!album.artist) return null;

    let foundCoverUrl: string | null = null;
    try {
        const resolution = await resolveAlbumCover({
            artistName: album.artist.name,
            albumTitle: album.title,
            rgMbid: album.rgMbid,
        });
        foundCoverUrl = resolution?.url ?? null;
    } catch (err) {
        logger.warn(
            `[COVER-ART] On-demand cover resolution failed for ${album.artist.name} - ${album.title}:`,
            err,
        );
    }
    if (foundCoverUrl) {
        void persistHealedAlbumCover(album.id, foundCoverUrl).catch((err) => {
            logger.warn(
                `[COVER-ART] Failed to persist on-demand cover for album ${album.id}:`,
                err,
            );
        });
    }
    return foundCoverUrl;
}

/** Sends image bytes, or 304 when the client already has them. */
function sendCoverImage(
    { req, res, cacheControl = COVER_ART_IMAGE_CACHE_CONTROL }: CoverReply,
    image: { etag: string; contentType: string | null; buffer: Buffer },
) {
    if (req.headers["if-none-match"] === image.etag) {
        logger.debug(`[COVER-ART] Client has cached version (304)`);
        return res.status(304).end();
    }
    if (image.contentType) res.setHeader("Content-Type", image.contentType);
    applyCoverArtCorsHeaders(res, req.headers.origin as string | undefined);
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Vary", "Accept");
    res.setHeader("ETag", image.etag);
    return res.send(image.buffer);
}

/** Answers from the Redis cache. Returns false when the image is not cached. */
async function trySendCachedCover(
    reply: CoverReply,
    cacheKey: string,
    coverUrl: string,
): Promise<boolean> {
    const label = `${coverUrl.substring(0, 60)}...`;
    try {
        const cached = await redisClient.get(cacheKey);
        if (!cached) {
            logger.debug(`[COVER-ART] ✗ Cache MISS for ${label}`);
            return false;
        }

        const cachedData = JSON.parse(cached);
        if (cachedData.notFound) {
            logger.debug(`[COVER-ART] Cached 404 for ${label}`);
            reply.res.status(404).json({ error: "Cover art not found" });
            return true;
        }

        logger.debug(`[COVER-ART] Cache HIT for ${label}`);
        sendCoverImage(reply, {
            etag: cachedData.etag,
            contentType: cachedData.contentType,
            buffer: Buffer.from(cachedData.data, "base64"),
        });
        return true;
    } catch (cacheError) {
        logger.warn("[COVER-ART] Redis cache read error:", cacheError);
        return false;
    }
}

async function writeCoverCache(
    cacheKey: string,
    ttlSeconds: number,
    value: Record<string, unknown>,
): Promise<void> {
    try {
        await redisClient.setEx(cacheKey, ttlSeconds, JSON.stringify(value));
    } catch (cacheError) {
        logger.warn("[COVER-ART] Redis cache write error:", cacheError);
    }
}

async function sendCoverFetchFailure(
    res: Response,
    cacheKey: string,
    failure: Extract<ExternalImageResult, { ok: false }>,
) {
    if (failure.status === "invalid_url") {
        logger.warn(`[COVER-ART] Blocked invalid cover URL: ${failure.url}`);
        return sendRouteError(res, 400, "Invalid cover art URL");
    }
    if (failure.status === "not_found") {
        await writeCoverCache(cacheKey, COVER_ART_NOT_FOUND_CACHE_TTL_SECONDS, {
            notFound: true,
        });
        return sendRouteError(res, 404, "Cover art not found");
    }
    logger.error(
        `[COVER-ART] Failed to fetch: ${failure.url} (${failure.message || "fetch error"})`,
    );
    return sendRouteError(res, 502, "Failed to fetch cover art");
}

/** Fetches, resizes, caches and sends an image of another host. */
async function serveExternalCover(reply: CoverReply, rawUrl: string) {
    const { req, res } = reply;
    const coverUrl = normalizeExternalImageUrl(rawUrl);
    if (!coverUrl) {
        logger.warn(`[COVER-ART] Blocked invalid cover URL: ${rawUrl}`);
        return sendRouteError(res, 400, "Invalid cover art URL");
    }

    // Snap the requested size to the allowlist and negotiate the
    // output format (webp when the client supports it). Without a
    // size the original bytes are served untouched.
    const size = snapCoverArtSize(req.query.size);
    const format = size
        ? negotiateCoverArtFormat(req.headers.accept)
        : "original";
    const cacheKey = `cover-art:${crypto
        .createHash("md5")
        .update(`${coverUrl}-${size || "original"}-${format}`)
        .digest("hex")}`;
    if (await trySendCachedCover(reply, cacheKey, coverUrl)) return;

    logger.debug(`[COVER-ART] Fetching: ${coverUrl.substring(0, 100)}...`);
    const fetched = await fetchExternalImage({
        url: coverUrl,
        timeoutMs: 15000,
        maxRetries: 3,
    });
    if (!fetched.ok) return sendCoverFetchFailure(res, cacheKey, fetched);

    // Resize before caching, so the cached variant matches size and format
    const { buffer, contentType, resized } = await resizeCoverArt({
        buffer: fetched.buffer,
        contentType: fetched.contentType,
        size,
        format,
    });
    const etag = resized
        ? crypto.createHash("md5").update(buffer).digest("hex")
        : fetched.etag;
    await writeCoverCache(cacheKey, COVER_ART_IMAGE_CACHE_TTL_SECONDS, {
        etag,
        contentType,
        data: buffer.toString("base64"),
    });
    return sendCoverImage(reply, { etag, contentType, buffer });
}

coverArtRouter.get<{ id?: string }>(
    "/cover-art{/:id}",
    asyncHandler(handleGetCoverArt),
);

/**
 * @openapi
 * /api/library/album-cover/{mbid}:
 *   get:
 *     summary: Fetch and cache album cover art by MusicBrainz release group ID
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: mbid
 *         required: true
 *         schema:
 *           type: string
 *         description: MusicBrainz release group MBID
 *     responses:
 *       200:
 *         description: Cover art URL
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 coverUrl:
 *                   type: string
 *       204:
 *         description: No cover art available for this MBID
 *       400:
 *         description: Valid MBID required
 *       401:
 *         description: Not authenticated
 */
// GET /library/album-cover/:mbid - Fetch and cache album cover by MBID
// This is called lazily by the frontend when an album doesn't have a cached cover
/**
 * Handles GET /api/library/album-cover/:mbid.
 */
export async function handleGetAlbumCover(
    req: Request<{ mbid: string }>,
    res: Response,
) {
    const { mbid } = req.params;

    if (!mbid || mbid.startsWith("temp-")) {
        return sendRouteError(res, 400, "Valid MBID required");
    }

    // Fetch from Cover Art Archive (this uses caching internally)
    const coverUrl = await coverArtService.getCoverArt(mbid);

    if (!coverUrl) {
        // Return 204 No Content instead of 404 to avoid console spam
        // Cover Art Archive doesn't have covers for all albums
        return res.status(204).send();
    }

    res.json({ coverUrl });
}

coverArtRouter.get<{ mbid: string }>(
    "/album-cover/:mbid",
    asyncHandler(handleGetAlbumCover),
);

/**
 * @openapi
 * /api/library/cover-art-colors:
 *   get:
 *     summary: Extract dominant colors from a cover art image
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: url
 *         required: true
 *         schema:
 *           type: string
 *         description: Cover art image URL to extract colors from
 *     responses:
 *       200:
 *         description: Extracted color palette
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 vibrant:
 *                   type: string
 *                 darkVibrant:
 *                   type: string
 *                 lightVibrant:
 *                   type: string
 *                 muted:
 *                   type: string
 *                 darkMuted:
 *                   type: string
 *                 lightMuted:
 *                   type: string
 *       400:
 *         description: URL parameter required or invalid
 *       404:
 *         description: Image not found
 *       401:
 *         description: Not authenticated
 */
// GET /library/cover-art-colors?url= - Extract colors from a cover art URL
/**
 * Handles GET /api/library/cover-art-colors.
 */
export async function handleGetCoverArtColors(req: Request, res: Response) {
    const { url } = req.query;

    if (!url) {
        return sendRouteError(res, 400, "URL parameter required");
    }

    const rawImageUrl = Array.isArray(url) ? url[0] : url;
    const imageUrl =
        typeof rawImageUrl === "string" ? rawImageUrl : String(rawImageUrl);
    const normalizedImageUrl = normalizeExternalImageUrl(imageUrl);
    if (!normalizedImageUrl) {
        logger.warn(`[COLORS] Blocked invalid image URL: ${imageUrl}`);
        return sendRouteError(res, 400, "Invalid image URL");
    }

    // Handle placeholder images - return default fallback colors
    if (
        normalizedImageUrl.includes("placeholder") ||
        normalizedImageUrl.startsWith("/placeholder")
    ) {
        logger.debug(
            `[COLORS] Placeholder image detected, returning fallback colors`,
        );
        return res.json({
            vibrant: "#1db954",
            darkVibrant: "#121212",
            lightVibrant: "#181818",
            muted: "#535353",
            darkMuted: "#121212",
            lightMuted: "#b3b3b3",
        });
    }

    // Create cache key for colors
    const cacheKey = `colors:${crypto
        .createHash("md5")
        .update(normalizedImageUrl)
        .digest("hex")}`;

    // Try to get from Redis cache first
    try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
            logger.debug(
                `[COLORS] Cache HIT for ${normalizedImageUrl.substring(0, 60)}...`,
            );
            return res.json(JSON.parse(cached));
        } else {
            logger.debug(
                `[COLORS] ✗ Cache MISS for ${normalizedImageUrl.substring(0, 60)}...`,
            );
        }
    } catch (cacheError) {
        logger.warn("[COLORS] Redis cache read error:", cacheError);
    }

    // Fetch the image
    logger.debug(
        `[COLORS] Fetching image: ${normalizedImageUrl.substring(0, 100)}...`,
    );
    const imageResult = await fetchExternalImage({
        url: normalizedImageUrl,
        timeoutMs: 15000,
        maxRetries: 2,
    });

    if (!imageResult.ok) {
        if (imageResult.status === "not_found") {
            logger.error(
                `[COLORS] Failed to fetch image: ${imageResult.url} (404)`,
            );
            return sendRouteError(res, 404, "Image not found");
        }

        logger.error(
            `[COLORS] Failed to fetch image: ${imageResult.url} (${imageResult.message || "fetch error"})`,
        );
        return sendRouteError(res, 504, "Image fetch failed");
    }

    const imageBuffer = imageResult.buffer;

    // Extract colors using sharp
    const colors = await extractColorsFromImage(imageBuffer);

    logger.debug(`[COLORS] Extracted colors:`, colors);

    // Cache the result for 30 days
    try {
        await redisClient.setEx(
            cacheKey,
            30 * 24 * 60 * 60, // 30 days
            JSON.stringify(colors),
        );
        logger.debug(`[COLORS] Cached colors for 30 days`);
    } catch (cacheError) {
        logger.warn("[COLORS] Redis cache write error:", cacheError);
    }

    res.json(colors);
}

coverArtRouter.get("/cover-art-colors", asyncHandler(handleGetCoverArtColors));
