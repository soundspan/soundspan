/**
 * YouTube Music Routes
 *
 * Exposes the ytmusic-streamer sidecar's functionality to the frontend.
 * All routes require authentication. Each user connects their own
 * YouTube Music account — OAuth credentials are stored per-user in
 * UserSettings.ytMusicOAuthJson.
 *
 * The /stream/:videoId endpoint proxies audio bytes from the sidecar
 * so that IP-locked YouTube URLs work correctly.
 */

import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireAuth, requireAuthOrToken } from "../middleware/auth";
import {
    ytMusicService,
    normalizeYtMusicStreamQuality,
} from "../services/youtubeMusic";
import {
    clearYtUserOAuth,
    getUserIdOrPublic,
    isYtMusicEnabled,
    getYtOAuthStatus,
    invalidateYtOAuth,
    pollYtOAuth,
    readYtLibrary,
    readYtPlayback,
    saveYtOAuth,
} from "../services/youtubeMusicCredentials";
import {
    closeStream,
    getHttpErrorStatus,
} from "../services/remoteProviders/response";
import { youtubeVideoIdSchema } from "../services/remoteProviders/streamInput";
import { forwardYoutubeAudio } from "../services/remoteProviders/streamResponse";
import { bindStreamAbort } from "../utils/streamAbort";
import { getSystemSettings } from "../utils/systemSettings";
import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import { trackMappingService } from "../services/trackMappingService";
import {
    ytMusicSearchLimiter,
    ytMusicStreamLimiter,
} from "../middleware/rateLimiter";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { asyncHandler } from "../middleware/asyncHandler";
import { parsePagination } from "../middleware/parsePagination";
import { validate } from "../middleware/validate";

const router = Router();
const authLog = logger.child("YouTubeMusicAuth");
const DEFAULT_YTMUSIC_STREAM_QUALITY = "high";
const MATCH_SCHEMA = z.object({
    artist: z.string().min(1),
    title: z.string().min(1),
    albumTitle: z.string().optional(),
    duration: z.number().positive().optional(),
    isrc: z.string().trim().min(6).max(20).optional(),
});
const MATCH_BATCH_SCHEMA = z.object({
    tracks: z.array(MATCH_SCHEMA).min(1).max(50),
});

// ── Guard middleware ───────────────────────────────────────────────

async function requireYtMusicEnabled(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    try {
        if (!(await isYtMusicEnabled())) {
            return res
                .status(403)
                .json({ error: "YouTube Music integration is not enabled" });
        }
        next();
    } catch {
        authLog.error("Integration settings check failed");
        sendInternalRouteError(res, "Internal server error");
    }
}

function sendMissingConnection(res: Response) {
    sendRouteError(
        res,
        401,
        "YouTube Music authentication expired or missing. Please reconnect your account.",
    );
}

function handleYtMusicAuthError(
    res: Response,
    err: unknown,
    userId: string,
): boolean {
    if (getHttpErrorStatus(err) !== 401) return false;
    invalidateYtOAuth(userId);
    sendExpiredConnection(res);
    return true;
}

function sendExpiredConnection(res: Response) {
    res.status(401).json({
        error: "YouTube Music authentication expired or invalid. Please reconnect your account.",
    });
}

type StreamProxyErrorBody = { error: string; message?: string };
const YT_MUSIC_STREAM_PROXY_ERRORS: Record<number, StreamProxyErrorBody> = {
    404: { error: "Stream not found" },
    451: {
        error: "age_restricted",
        message:
            "This content requires age verification and cannot be streamed via YouTube Music.",
    },
    503: { error: "YouTube Music streaming is busy" },
    504: { error: "YouTube Music stream timed out" },
};
function handleYtMusicStreamProxyError(res: Response, err: unknown): boolean {
    const status = getHttpErrorStatus(err);
    if (typeof status !== "number" || !YT_MUSIC_STREAM_PROXY_ERRORS[status])
        return false;
    res.status(status).json(YT_MUSIC_STREAM_PROXY_ERRORS[status]);
    return true;
}
const getRequestedStreamQuality = (rawQuality: unknown): string | undefined => {
    if (typeof rawQuality !== "string") {
        return undefined;
    }
    const trimmed = rawQuality.trim();
    return trimmed.length > 0 ? trimmed : undefined;
};

/** Parse a query limit into a bounded integer in [1, 100]; falls back to 100. */
const parseBoundedLimit = (raw: unknown): number => {
    // A shared parseBoundedInt utility may supersede this route-local parser.
    const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
    if (!Number.isFinite(parsed)) {
        return 100;
    }
    return Math.min(100, Math.max(1, parsed));
};

async function resolveYtMusicStreamQuality(
    userId: string,
    rawRequestedQuality: unknown,
): Promise<string> {
    const requestedQuality = getRequestedStreamQuality(rawRequestedQuality);
    if (requestedQuality) {
        return requestedQuality;
    }

    try {
        const settings = await prisma.userSettings.findUnique({
            where: { userId },
            select: { ytMusicQuality: true },
        });
        return (
            normalizeYtMusicStreamQuality(settings?.ytMusicQuality) ??
            DEFAULT_YTMUSIC_STREAM_QUALITY
        );
    } catch {
        streamLog.warn("Failed to read stream quality, using the default");
        return DEFAULT_YTMUSIC_STREAM_QUALITY;
    }
}

// ── Status ─────────────────────────────────────────────────────────

/**
 * @openapi
 * /api/ytmusic/status:
 *   get:
 *     summary: Check YouTube Music integration and authentication status
 *     tags: [YouTube Music]
 *     responses:
 *       200:
 *         description: YouTube Music status including enabled, available, and authentication state
 *       401:
 *         description: Not authenticated
 */
router.get(
    "/status",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;
            const settings = await getSystemSettings();
            const oauthConfigured = !!(
                settings?.ytMusicClientId && settings?.ytMusicClientSecret
            );

            if (!settings || !(await ytMusicService.isAvailable())) {
                return res.json({
                    enabled: settings?.ytMusicEnabled ?? false,
                    available: false,
                    authenticated: false,
                    credentialsConfigured: oauthConfigured,
                    oauthConfigured,
                });
            }

            // Try to restore OAuth if needed, then check status
            const authStatus = await getYtOAuthStatus(userId);

            return res.json({
                enabled: settings.ytMusicEnabled,
                available: true,
                credentialsConfigured: oauthConfigured,
                oauthConfigured,
                ...authStatus,
            });
        } catch {
            authLog.error("Connection status check failed");
            sendInternalRouteError(res, "Failed to check YouTube Music status");
        }
    }),
);

// ── OAuth Device Code Flow (per-user) ──────────────────────────────

/**
 * @openapi
 * /api/ytmusic/auth/device-code:
 *   post:
 *     summary: Initiate OAuth device code flow for YouTube Music authentication
 *     tags: [YouTube Music]
 *     responses:
 *       200:
 *         description: Device code and verification URL for user authorization
 *       400:
 *         description: YouTube Music client credentials not configured
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/auth/device-code",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const settings = await getSystemSettings();
            if (!settings?.ytMusicClientId || !settings?.ytMusicClientSecret) {
                return res.status(400).json({
                    error: "YouTube Music Client ID and Secret must be configured by an admin first",
                });
            }

            const result = await ytMusicService.initiateDeviceAuth(
                settings.ytMusicClientId,
                settings.ytMusicClientSecret,
            );

            res.json(result);
        } catch {
            authLog.error("Device code initiation failed");
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/auth/device-code/poll:
 *   post:
 *     summary: Poll device code authorization status for YouTube Music OAuth
 *     tags: [YouTube Music]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [deviceCode]
 *             properties:
 *               deviceCode:
 *                 type: string
 *     responses:
 *       200:
 *         description: Authorization status. A pending reply with slowDown set to true adds five seconds to this and subsequent polling intervals.
 *       400:
 *         description: Missing deviceCode or client credentials not configured
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/auth/device-code/poll",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;
            const deviceCode: unknown = req.body?.deviceCode;

            if (typeof deviceCode !== "string" || !deviceCode.trim()) {
                return res
                    .status(400)
                    .json({ error: "deviceCode is required" });
            }

            const result = await pollYtOAuth(userId, deviceCode);
            if (result === null) {
                return res.status(400).json({
                    error: "YouTube Music Client ID and Secret not configured",
                });
            }
            res.json(result);
        } catch {
            authLog.error("Device code poll failed");
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/auth/save-token:
 *   post:
 *     summary: Save OAuth token JSON for YouTube Music authentication
 *     tags: [YouTube Music]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [oauthJson]
 *             properties:
 *               oauthJson:
 *                 type: string
 *                 description: OAuth credentials as a JSON string
 *     responses:
 *       200:
 *         description: OAuth token saved successfully
 *       400:
 *         description: Missing or invalid oauthJson
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/auth/save-token",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;
            const { oauthJson } = req.body;

            if (!oauthJson) {
                return res.status(400).json({ error: "oauthJson is required" });
            }

            // Validate it's proper JSON
            try {
                JSON.parse(oauthJson);
            } catch {
                return res
                    .status(400)
                    .json({ error: "Invalid JSON in oauthJson" });
            }

            const success = await saveYtOAuth(userId, oauthJson);
            if (success) authLog.info("OAuth credentials saved");
            res.json({ success });
        } catch {
            authLog.error("OAuth save failed");
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/auth/clear:
 *   post:
 *     summary: Clear YouTube Music OAuth credentials for the current user
 *     tags: [YouTube Music]
 *     responses:
 *       200:
 *         description: OAuth credentials cleared successfully
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/auth/clear",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;

            await clearYtUserOAuth(userId);

            authLog.info("OAuth credentials cleared");
            res.json({ success: true });
        } catch {
            authLog.error("OAuth clear failed");
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

// ── Search ─────────────────────────────────────────────────────────
// Search and gap-fill matching intentionally skip personal library access checks:
// the sidecar executes these operations with public clients so user OAuth
// search history is not affected.

/**
 * @openapi
 * /api/ytmusic/search:
 *   post:
 *     summary: Search YouTube Music catalog
 *     tags: [YouTube Music]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [query]
 *             properties:
 *               query:
 *                 type: string
 *               filter:
 *                 type: string
 *     responses:
 *       200:
 *         description: Search results from YouTube Music
 *       400:
 *         description: Missing query parameter
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/search",
    requireAuth,
    requireYtMusicEnabled,
    ytMusicSearchLimiter,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;

            const { query, filter } = req.body;
            if (!query) {
                return res.status(400).json({ error: "query is required" });
            }
            const result = await ytMusicService.searchCanonical(
                userId,
                query,
                filter,
            );
            res.json(result);
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Search failed:", err);
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

// ── Browse ─────────────────────────────────────────────────────────

/**
 * @openapi
 * /api/ytmusic/album/{browseId}:
 *   get:
 *     summary: Get YouTube Music album details by browse ID
 *     tags: [YouTube Music]
 *     parameters:
 *       - in: path
 *         name: browseId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Album details from YouTube Music
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.get(
    "/album/:browseId",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request<{ browseId: string }>, res: Response) => {
        try {
            const effectiveUserId = await getUserIdOrPublic(req.user!.id);
            const album = await ytMusicService.getAlbum(
                effectiveUserId,
                req.params.browseId,
            );
            res.json(album);
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Get album failed:", err);
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/artist/{channelId}:
 *   get:
 *     summary: Get YouTube Music artist details by channel ID
 *     tags: [YouTube Music]
 *     parameters:
 *       - in: path
 *         name: channelId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Artist details from YouTube Music
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.get(
    "/artist/:channelId",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request<{ channelId: string }>, res: Response) => {
        try {
            const effectiveUserId = await getUserIdOrPublic(req.user!.id);
            const artist = await ytMusicService.getArtist(
                effectiveUserId,
                req.params.channelId,
            );
            res.json(artist);
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Get artist failed:", err);
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/song/{videoId}:
 *   get:
 *     summary: Get YouTube Music song details by video ID
 *     tags: [YouTube Music]
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Song details from YouTube Music
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.get(
    "/song/:videoId",
    requireAuth,
    requireYtMusicEnabled,
    asyncHandler(async (req: Request<{ videoId: string }>, res: Response) => {
        try {
            const effectiveUserId = await getUserIdOrPublic(req.user!.id);
            const song = await ytMusicService.getSong(
                effectiveUserId,
                req.params.videoId,
            );
            res.json(song);
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Get song failed:", err);
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

// ── Stream Info ────────────────────────────────────────────────────
// Returns metadata about a YT Music stream (bitrate, codec, etc.)
// without proxying the actual audio bytes. Used by the player UI
// to display quality information.

/**
 * @openapi
 * /api/ytmusic/stream-info/{videoId}:
 *   get:
 *     summary: Get stream metadata (bitrate, codec, duration) for a YouTube Music track
 *     tags: [YouTube Music]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: quality
 *         schema:
 *           type: string
 *         description: Requested stream quality (e.g. high, low)
 *     responses:
 *       200:
 *         description: Stream metadata including bitrate, codec, and duration
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 *       404:
 *         description: Stream not found
 *       451:
 *         description: Content is age-restricted and cannot be streamed
 */
router.get(
    "/stream-info/:videoId",
    requireAuthOrToken,
    requireYtMusicEnabled,
    ytMusicStreamLimiter,
    asyncHandler(async (req: Request<{ videoId: string }>, res: Response) => {
        try {
            const userId = req.user!.id;
            const effectiveUserId = await getUserIdOrPublic(userId);

            const { videoId } = req.params;
            const quality = await resolveYtMusicStreamQuality(
                userId,
                req.query.quality,
            );

            const info = await ytMusicService.getStreamInfo(
                effectiveUserId,
                videoId,
                quality,
            );

            res.json({
                videoId: info.videoId,
                abr: info.abr,
                acodec: info.acodec,
                duration: info.duration,
                content_type: info.content_type,
            });
        } catch (err: unknown) {
            if (getHttpErrorStatus(err) === 404) {
                return res.status(404).json({ error: "Stream not found" });
            }
            if (getHttpErrorStatus(err) === 451) {
                return res.status(451).json({
                    error: "age_restricted",
                    message:
                        "This content requires age verification and cannot be streamed via YouTube Music.",
                });
            }
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Stream info failed:", err);
            sendInternalRouteError(res, "Failed to get stream info");
        }
    }),
);

type StreamRequest = Request<{ videoId: string }>;
type Access = "listener" | "public";

const streamLog = logger.child("YouTubeMusicStream");
const streamQuality = z.string().trim().toLowerCase().optional();

function streamAccess(res: Response, signal: AbortSignal) {
    return async () => {
        if (signal.aborted) return false;
        const enabled = await isYtMusicEnabled();
        if (signal.aborted) return false;
        if (!enabled)
            sendRouteError(
                res,
                403,
                "YouTube Music integration is not enabled",
            );
        return enabled;
    };
}

function readStreamRequest(
    req: StreamRequest,
    res: Response,
    signal: AbortSignal,
) {
    const id = youtubeVideoIdSchema.safeParse(req.params.videoId);
    if (!id.success) {
        sendRouteError(res, 400, "Invalid videoId");
        return null;
    }
    const quality = streamQuality.safeParse(req.query.quality);
    if (
        !quality.success ||
        (quality.data && !normalizeYtMusicStreamQuality(quality.data))
    ) {
        sendRouteError(res, 400, "Invalid quality");
        return null;
    }
    return {
        videoId: id.data,
        quality: quality.data,
        range: req.headers.range,
        signal,
        ready: streamAccess(res, signal),
    };
}

type StreamInput = NonNullable<ReturnType<typeof readStreamRequest>>;

async function openAudio(input: StreamInput, listener: string | null) {
    const { videoId, range, signal, ready } = input;
    if (listener === null) {
        if (!(await ready()) || signal.aborted) return null;
        const quality = normalizeYtMusicStreamQuality(input.quality || "HIGH");
        return ytMusicService.getStreamProxy(
            "__public__",
            videoId,
            quality,
            range,
            signal,
        );
    }
    return readYtPlayback(
        listener,
        ready,
        async (identity, current) => {
            if (signal.aborted) return null;
            const quality = await resolveYtMusicStreamQuality(
                listener,
                input.quality,
            );
            if (!current() || signal.aborted) return null;
            return ytMusicService.getStreamProxy(
                identity,
                videoId,
                quality,
                range,
                signal,
            );
        },
        closeStream,
    );
}

function audioError(res: Response, access: Access, error: unknown) {
    if (handleYtMusicStreamProxyError(res, error)) return;
    if (access === "listener" && getHttpErrorStatus(error) === 401) {
        sendExpiredConnection(res);
        return;
    }
    streamLog.error("Stream proxy failed");
    sendInternalRouteError(res, "Failed to stream audio");
}

function proxyAudio(access: Access) {
    return asyncHandler(async (req: StreamRequest, res: Response) => {
        const { signal, dispose } = bindStreamAbort(req, res);
        const closed = () =>
            signal.aborted ||
            req.aborted ||
            res.headersSent ||
            res.destroyed ||
            res.writableEnded;
        try {
            if (closed()) return;
            const input = readStreamRequest(req, res, signal);
            if (!input) return;
            const stream = await openAudio(
                input,
                access === "public" ? null : req.user!.id,
            );
            if (closed()) {
                if (stream) closeStream(stream);
                return;
            }
            if (!stream) return sendMissingConnection(res);
            forwardYoutubeAudio(res, stream, "Upstream stream failed");
        } catch (error) {
            if (!closed()) audioError(res, access, error);
        } finally {
            dispose();
        }
    });
}

// ── Stream Proxy ───────────────────────────────────────────────────
// This is the critical endpoint: the frontend requests audio from here,
// and we pipe it from the sidecar. This avoids exposing IP-locked
// YouTube CDN URLs directly to the browser.

/**
 * @openapi
 * /api/ytmusic/stream/{videoId}:
 *   get:
 *     summary: Proxy audio stream from YouTube Music sidecar
 *     tags: [YouTube Music]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *           pattern: "^[A-Za-z0-9_-]{11}$"
 *       - in: query
 *         name: quality
 *         schema:
 *           type: string
 *         description: Low, medium, high or lossless. Case insensitive. Omit to use listener settings.
 *     responses:
 *       200:
 *         description: Audio stream bytes piped from the YouTube Music sidecar
 *         content:
 *           audio/*:
 *             schema:
 *               type: string
 *               format: binary
 *       206:
 *         description: Partial content (range request)
 *       400:
 *         description: Invalid video ID or quality parameter
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 *       404:
 *         description: Stream not found
 *       451:
 *         description: Content is age-restricted and cannot be streamed
 *       502:
 *         description: Invalid or interrupted upstream audio
 *       503:
 *         description: Stream queue is busy
 *       504:
 *         description: Timed out waiting for audio
 */
router.get(
    "/stream/:videoId",
    requireAuthOrToken,
    ytMusicStreamLimiter,
    proxyAudio("listener"),
);

// ── Library ────────────────────────────────────────────────────────

/**
 * @openapi
 * /api/ytmusic/library/songs:
 *   get:
 *     summary: Get songs from the user's YouTube Music library
 *     tags: [YouTube Music]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 100
 *         description: Maximum number of songs to return
 *     responses:
 *       200:
 *         description: List of library songs
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.get(
    "/library/songs",
    requireAuth,
    requireYtMusicEnabled,
    parsePagination(),
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;
            const limit =
                req.pagination?.limit ?? parseBoundedLimit(req.query.limit);
            const songs = await readYtLibrary(userId, () =>
                ytMusicService.getLibrarySongs(userId, limit),
            );
            if (!songs) return sendMissingConnection(res);
            res.json({ songs });
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            authLog.error("Library songs failed");
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/library/albums:
 *   get:
 *     summary: Get albums from the user's YouTube Music library
 *     tags: [YouTube Music]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 100
 *         description: Maximum number of albums to return
 *     responses:
 *       200:
 *         description: List of library albums
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.get(
    "/library/albums",
    requireAuth,
    requireYtMusicEnabled,
    parsePagination(),
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;
            const limit =
                req.pagination?.limit ?? parseBoundedLimit(req.query.limit);
            const albums = await readYtLibrary(userId, () =>
                ytMusicService.getLibraryAlbums(userId, limit),
            );
            if (!albums) return sendMissingConnection(res);
            res.json({ albums });
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            authLog.error("Library albums failed");
            sendInternalRouteError(res, "Internal server error");
        }
    }),
);

// ── Gap-Fill Match ─────────────────────────────────────────────────

/**
 * @openapi
 * /api/ytmusic/match:
 *   post:
 *     summary: Find the best YouTube Music match for a given track
 *     tags: [YouTube Music]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [artist, title]
 *             properties:
 *               artist:
 *                 type: string
 *               title:
 *                 type: string
 *               albumTitle:
 *                 type: string
 *               duration:
 *                 type: number
 *               isrc:
 *                 type: string
 *     responses:
 *       200:
 *         description: Best matching track from YouTube Music
 *       400:
 *         description: Missing required artist and title fields
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/match",
    requireAuth,
    requireYtMusicEnabled,
    ytMusicSearchLimiter,
    validate({ body: MATCH_SCHEMA }),
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;

            const parsed = MATCH_SCHEMA.safeParse(req.valid?.body ?? req.body);
            if (!parsed.success) {
                return res
                    .status(400)
                    .json({ error: "artist and title are required" });
            }
            const match = await ytMusicService.findMatchForTrack(
                userId,
                parsed.data.artist,
                parsed.data.title,
                parsed.data.albumTitle,
                parsed.data.duration,
                parsed.data.isrc,
            );
            res.json({ match });
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Match failed:", err);
            sendInternalRouteError(res, "Failed to find matching track");
        }
    }),
);

// ── Batch Gap-Fill Match ───────────────────────────────────────────

/**
 * @openapi
 * /api/ytmusic/match-batch:
 *   post:
 *     summary: Batch-match multiple tracks against YouTube Music catalog
 *     tags: [YouTube Music]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [tracks]
 *             properties:
 *               tracks:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 50
 *                 items:
 *                   type: object
 *                   properties:
 *                     artist:
 *                       type: string
 *                     title:
 *                       type: string
 *                     albumTitle:
 *                       type: string
 *                     duration:
 *                       type: number
 *                     isrc:
 *                       type: string
 *     responses:
 *       200:
 *         description: Matches keyed by index for each input track
 *       400:
 *         description: Invalid or missing tracks array
 *       401:
 *         description: Not authenticated or YouTube Music auth expired
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.post(
    "/match-batch",
    requireAuth,
    requireYtMusicEnabled,
    ytMusicSearchLimiter,
    validate({ body: MATCH_BATCH_SCHEMA }),
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;

            const parsed = MATCH_BATCH_SCHEMA.safeParse(
                req.valid?.body ?? req.body,
            );
            if (!parsed.success) {
                return res
                    .status(400)
                    .json({ error: "tracks array is required" });
            }

            const matches = await ytMusicService.findMatchesForAlbum(
                userId,
                parsed.data.tracks,
            );

            // Fire-and-forget: persist matched tracks as TrackYtMusic rows
            // TrackMapping rows are created when the frontend sends trackIds
            // via the track-mappings/batch endpoint or album-level fetch
            Promise.resolve().then(async () => {
                try {
                    for (let i = 0; i < matches.length; i++) {
                        const match = matches[i];
                        if (!match) continue;
                        const inputTrack = parsed.data.tracks[i];
                        await trackMappingService.upsertTrackYtMusic({
                            videoId: match.videoId,
                            title: match.title,
                            artist: inputTrack.artist,
                            album: inputTrack.albumTitle || "",
                            duration: match.duration,
                        });
                    }
                } catch (err) {
                    logger.warn(
                        "[YTMusic Route] Failed to persist gap-fill TrackYtMusic rows:",
                        err,
                    );
                }
            });

            // Return matches keyed by index for easy lookup
            res.json({ matches });
        } catch (err: unknown) {
            if (handleYtMusicAuthError(res, err, req.user!.id)) return;
            logger.error("[YTMusic Route] Batch match failed:", err);
            sendInternalRouteError(res, "Failed to batch-match tracks");
        }
    }),
);

// ── Public Stream Routes (no user OAuth required) ─────────────────
// These endpoints use the "__public__" user_id sentinel to bypass
// OAuth on the sidecar. yt-dlp extraction is unauthenticated.
// Users must still be logged into Soundspan (requireAuthOrToken)
// and YT Music must be admin-enabled (requireYtMusicEnabled).

/**
 * @openapi
 * /api/ytmusic/stream-info-public/{videoId}:
 *   get:
 *     summary: Get stream metadata without YT Music OAuth
 *     tags: [YouTube Music]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Stream metadata
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: YouTube Music integration is not enabled
 */
router.get(
    "/stream-info-public/:videoId",
    requireAuthOrToken,
    requireYtMusicEnabled,
    ytMusicStreamLimiter,
    asyncHandler(async (req: Request<{ videoId: string }>, res: Response) => {
        try {
            const { videoId } = req.params;
            const quality = normalizeYtMusicStreamQuality(
                (req.query.quality as string) || "HIGH",
            );

            const info = await ytMusicService.getStreamInfo(
                "__public__",
                videoId,
                quality,
            );

            res.json({
                videoId: info.videoId,
                abr: info.abr,
                acodec: info.acodec,
                duration: info.duration,
                content_type: info.content_type,
            });
        } catch (err: unknown) {
            if (getHttpErrorStatus(err) === 404) {
                return res.status(404).json({ error: "Stream not found" });
            }
            if (getHttpErrorStatus(err) === 451) {
                return res.status(451).json({
                    error: "age_restricted",
                    message:
                        "This content requires age verification and cannot be streamed via YouTube Music.",
                });
            }
            logger.error("[YTMusic Route] Public stream info failed:", err);
            sendInternalRouteError(res, "Failed to get stream info");
        }
    }),
);

/**
 * @openapi
 * /api/ytmusic/stream-public/{videoId}:
 *   get:
 *     summary: Proxy audio stream without YT Music OAuth
 *     tags: [YouTube Music]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: videoId
 *         required: true
 *         schema:
 *           type: string
 *           pattern: "^[A-Za-z0-9_-]{11}$"
 *       - in: query
 *         name: quality
 *         schema:
 *           type: string
 *         description: Low, medium, high or lossless. Case insensitive. Defaults to high.
 *     responses:
 *       200:
 *         description: Audio stream bytes
 *       206:
 *         description: Partial content (range request)
 *       400:
 *         description: Invalid video ID or quality parameter
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: YouTube Music integration is not enabled
 *       502:
 *         description: Invalid or interrupted upstream audio
 *       503:
 *         description: Stream queue is busy
 *       504:
 *         description: Timed out waiting for audio
 */
router.get(
    "/stream-public/:videoId",
    requireAuthOrToken,
    ytMusicStreamLimiter,
    proxyAudio("public"),
);

export default router;
