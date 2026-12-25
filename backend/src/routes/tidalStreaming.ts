/**
 * TIDAL Streaming Routes
 *
 * Per-user TIDAL streaming endpoints. Mirrors the YouTube Music
 * streaming pattern: each user connects their own TIDAL account
 * via device-code OAuth. Admin must have TIDAL enabled for the
 * streaming option to appear.
 *
 * Routes:
 *   GET  /status                - Check if TIDAL streaming is available
 *   POST /auth/device-code      - Initiate device code OAuth
 *   POST /auth/device-code/poll - Poll for auth completion
 *   POST /auth/save-token       - Save OAuth token manually
 *   POST /auth/clear            - Clear user's TIDAL auth
 *   POST /search                - Search TIDAL
 *   POST /match                 - Match a single track
 *   POST /match-batch           - Batch match tracks (gap-fill)
 *   GET  /stream-info/:trackId  - Stream metadata (quality, codec)
 *   GET  /stream/:trackId       - Audio stream proxy
 */

import { Router, Request, Response } from "express";
import { z } from "zod";
import { requireAuth, requireAuthOrToken } from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { tidalStoredCredentials } from "../services/tidalAuthResponses";
import { InvalidTidalTokenResponse } from "../services/tidalDeviceAuth";
import {
    tidalTransportUnavailable,
    TidalUnavailableError,
    clearTidalUserOAuth,
    failedTidalExchange,
    getTidalListenerStatus,
    pollTidalOAuth,
    readTidalSession,
    saveTidalOAuth,
    tidalAccess,
} from "../services/tidalCredentials";
import {
    tidalStreamingService,
    type TidalMatchResult,
} from "../services/tidalStreaming";
import { terminateCommittedStream } from "../services/mappedProviderStream";
import { closeStream } from "../services/remoteProviders/response";
import { bindStreamAbort } from "../utils/streamAbort";
import { logger } from "../utils/logger";
import { trackMappingService } from "../services/trackMappingService";
import { qualifiedTidalTitle } from "../services/tidalTitle";

const router = Router();
const authLog = logger.child("TidalStreaming");

// A credential operation reserves its order before it runs this check.
function checkAccess(res: Response, signal?: AbortSignal, setup = false) {
    return async () => {
        const closed = () =>
            Boolean(signal?.aborted || res.destroyed || res.writableEnded);
        const access = await tidalAccess(closed, setup);
        if (closed()) return false;
        if (access === "disabled")
            sendRouteError(res, 404, "TIDAL streaming is not enabled");
        if (access === "shared")
            sendRouteError(res, 409, "TIDAL uses the server's shared account");
        if (access === "unavailable") unavailable(res);
        return access === "ready";
    };
}

const requireTidalStreamingEnabled = asyncHandler(async (_req, res, next) => {
    const ready = checkAccess(res, undefined, true);
    if (await ready()) next();
});

function unavailable(res: Response) {
    if (!res.headersSent && !res.destroyed && !res.writableEnded)
        sendRouteError(res, 503, "TIDAL service is not available");
}

async function checkTidalTransport(error: unknown) {
    if (await tidalTransportUnavailable(error))
        throw new TidalUnavailableError();
}

async function handleOutage(res: Response, error: unknown) {
    if (res.headersSent || res.destroyed || res.writableEnded) return false;
    if (!(await tidalTransportUnavailable(error))) return false;
    unavailable(res);
    return true;
}

async function disconnected(res: Response) {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    if (!(await tidalStreamingService.isAvailable())) return unavailable(res);
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    return sendRouteError(res, 401, "Not authenticated to TIDAL");
}

function isTidalCredential(value: string) {
    try {
        return tidalStoredCredentials.safeParse(JSON.parse(value) as unknown)
            .success;
    } catch {
        return false;
    }
}

// ── Routes ─────────────────────────────────────────────────────────

// Auth is applied per-route so that stream endpoints can use
// requireAuthOrToken (query-param token for the audio element).

/**
 * @openapi
 * /api/tidal-streaming/status:
 *   get:
 *     summary: Check TIDAL streaming availability for the current user
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: TIDAL streaming status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 enabled:
 *                   type: boolean
 *                 available:
 *                   type: boolean
 *                 authenticated:
 *                   type: boolean
 *                 credentialsConfigured:
 *                   type: boolean
 *                 sharedAccount:
 *                   type: boolean
 *                   description: True while every user streams through the admin TIDAL account
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /status
 * Check TIDAL streaming availability for the current user.
 */
router.get(
    "/status",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const userId = req.user!.id;
            res.json(await getTidalListenerStatus(userId));
        } catch {
            authLog.error("Status check failed");
            sendInternalRouteError(res, "Failed to check TIDAL status");
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/auth/device-code:
 *   post:
 *     summary: Initiate TIDAL device-code OAuth flow
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Device code and verification URI
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 device_code:
 *                   type: string
 *                 user_code:
 *                   type: string
 *                 verification_uri:
 *                   type: string
 *                 verification_uri_complete:
 *                   type: string
 *                 expires_in:
 *                   type: integer
 *                 interval:
 *                   type: integer
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: TIDAL streaming is not enabled
 *       409:
 *         description: Personal sign-in is off while an admin shares the TIDAL account
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * POST /auth/device-code
 * Initiate device-code OAuth flow for the current user.
 */
router.post(
    "/auth/device-code",
    requireAuth,
    requireTidalStreamingEnabled,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const deviceAuth = await tidalStreamingService.initiateDeviceAuth();
            res.json({
                device_code: deviceAuth.device_code,
                user_code: deviceAuth.user_code,
                verification_uri: deviceAuth.verification_uri,
                verification_uri_complete: deviceAuth.verification_uri_complete,
                expires_in: deviceAuth.expires_in,
                interval: deviceAuth.interval,
            });
        } catch {
            authLog.error("Device auth failed");
            sendInternalRouteError(res, "Failed to initiate TIDAL auth");
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/auth/device-code/poll:
 *   post:
 *     summary: Poll for TIDAL device-code auth completion
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - deviceCode
 *             properties:
 *               deviceCode:
 *                 type: string
 *     responses:
 *       200:
 *         description: Auth status (pending, success with username, or terminal connection error). A pending result with slowDown true adds five seconds to each subsequent interval.
 *       500:
 *         description: Failed to obtain a device-code exchange response
 *       400:
 *         description: deviceCode is required
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: TIDAL streaming is not enabled
 *       409:
 *         description: Personal sign-in is off while an admin shares the TIDAL account
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * POST /auth/device-code/poll
 * Poll for device-code auth completion.
 */
router.post(
    "/auth/device-code/poll",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        const schema = z.object({
            deviceCode: z.string().refine((value) => value.trim().length > 0),
        });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            return sendRouteError(res, 400, "deviceCode is required");
        }

        const userId = req.user!.id;

        try {
            const result = await pollTidalOAuth(
                userId,
                parsed.data.deviceCode,
                checkAccess(res, undefined, true),
            );
            if (result !== null) res.json(result);
        } catch (error) {
            authLog.error("Poll auth failed");
            if (error instanceof InvalidTidalTokenResponse) {
                return res.json(failedTidalExchange);
            }
            sendInternalRouteError(res, "Device-code poll failed", {
                status: "error",
            });
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/auth/save-token:
 *   post:
 *     summary: Save a TIDAL OAuth token manually
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - oauthJson
 *             properties:
 *               oauthJson:
 *                 type: string
 *                 description: JSON object with a nonempty access_token and a string refresh_token
 *     responses:
 *       500:
 *         description: Saving or restoring the connection failed
 *       200:
 *         description: Whether the save completed before logout or another sign-in
 *       400:
 *         description: oauthJson must contain TIDAL credentials
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: TIDAL streaming is not enabled
 *       409:
 *         description: Personal sign-in is off while an admin shares the TIDAL account
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * POST /auth/save-token
 * Save TIDAL OAuth token manually (e.g. from external auth).
 */
router.post(
    "/auth/save-token",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        const schema = z.object({ oauthJson: z.string() });
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            return sendRouteError(res, 400, "oauthJson is required");
        }
        if (!isTidalCredential(parsed.data.oauthJson)) {
            return sendRouteError(res, 400, "Invalid TIDAL credentials");
        }

        const userId = req.user!.id;

        try {
            const success = await saveTidalOAuth(
                userId,
                parsed.data.oauthJson,
                checkAccess(res, undefined, true),
            );
            if (success !== null) res.json({ success });
        } catch {
            authLog.error("Save token failed");
            sendInternalRouteError(res, "Failed to save TIDAL token");
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/auth/clear:
 *   post:
 *     summary: Clear the user's TIDAL auth credentials
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: TIDAL auth cleared
 *       401:
 *         description: Not authenticated
 */
/**
 * POST /auth/clear
 * Clear user's TIDAL auth credentials.
 */
router.post(
    "/auth/clear",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        const userId = req.user!.id;

        try {
            await clearTidalUserOAuth(userId);

            res.json({ success: true });
        } catch {
            authLog.error("Clear auth failed");
            sendInternalRouteError(res, "Failed to clear TIDAL auth");
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/search:
 *   post:
 *     summary: Search TIDAL catalog using the user's credentials
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - query
 *             properties:
 *               query:
 *                 type: string
 *               filter:
 *                 type: string
 *     responses:
 *       200:
 *         description: TIDAL search results
 *       400:
 *         description: query is required
 *       401:
 *         description: Not authenticated or not authenticated to TIDAL
 *       404:
 *         description: TIDAL streaming is not enabled
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * POST /search
 * Search TIDAL using the user's credentials.
 */
router.post(
    "/search",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        const userId = req.user!.id;
        const parsed = z
            .object({ query: z.string(), filter: z.string().optional() })
            .safeParse(req.body);
        if (!parsed.success)
            return sendRouteError(res, 400, "query is required");
        try {
            const result = await readTidalSession(
                userId,
                checkAccess(res),
                async (_current, _retired, listener) => ({
                    data: await tidalStreamingService.search(
                        listener,
                        parsed.data.query,
                    ),
                }),
            );
            if (!result) return disconnected(res);
            res.json(result.data);
        } catch (error) {
            if (await handleOutage(res, error)) return;
            authLog.error("Search failed");
            sendInternalRouteError(res, "TIDAL search failed");
        }
    }),
);

const matchTrack = z.object({
    artist: z.string(),
    title: z.string(),
    albumTitle: z.string().optional(),
    duration: z.number().positive().optional(),
    isrc: z.string().trim().min(6).max(20).optional(),
});
const maxBatch = 50;
const matchBatch = z.object({ tracks: z.array(matchTrack).max(maxBatch) });

async function saveMatches(
    tracks: z.output<typeof matchTrack>[],
    matches: (TidalMatchResult | null)[],
) {
    try {
        for (let i = 0; i < maxBatch && i < tracks.length; i++) {
            const match = matches[i];
            if (!match) continue;
            await trackMappingService.upsertTrackTidal({
                tidalId: match.id,
                title: qualifiedTidalTitle(match.title, match.version),
                artist: match.artist,
                album: tracks[i].albumTitle || match.album || "",
                duration: match.duration,
                isrc: match.isrc,
            });
        }
    } catch {
        authLog.warn("Failed to persist gap-fill tracks");
    }
}

/**
 * @openapi
 * /api/tidal-streaming/match:
 *   post:
 *     summary: Match a single track against the TIDAL catalog
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - artist
 *               - title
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
 *         description: Matched TIDAL track or null
 *       400:
 *         description: artist and title are required
 *       401:
 *         description: Not authenticated or not authenticated to TIDAL
 *       404:
 *         description: TIDAL streaming is not enabled
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * POST /match
 * Match a single track against TIDAL (gap-fill).
 */
router.post(
    "/match",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        const userId = req.user!.id;
        const parsed = matchTrack.safeParse(req.body);
        if (!parsed.success)
            return sendRouteError(res, 400, "artist and title are required");
        const { artist, title, albumTitle, duration, isrc } = parsed.data;
        try {
            const result = await readTidalSession(
                userId,
                checkAccess(res),
                async (_current, _retired, listener) => ({
                    match: await tidalStreamingService.findMatchForTrack(
                        listener,
                        artist,
                        title,
                        albumTitle,
                        duration,
                        isrc,
                        checkTidalTransport,
                    ),
                }),
            );
            if (!result) return disconnected(res);
            res.json(result);
        } catch (error) {
            if (await handleOutage(res, error)) return;
            authLog.error("Match failed");
            sendInternalRouteError(res, "TIDAL match failed");
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/match-batch:
 *   post:
 *     summary: Batch match tracks against TIDAL for album gap-fill
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - tracks
 *             properties:
 *               tracks:
 *                 type: array
 *                 maxItems: 50
 *                 items:
 *                   type: object
 *                   required:
 *                     - artist
 *                     - title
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
 *         description: Array of matched TIDAL tracks
 *       400:
 *         description: tracks array is required
 *       401:
 *         description: Not authenticated or not authenticated to TIDAL
 *       404:
 *         description: TIDAL streaming is not enabled
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * POST /match-batch
 * Batch match tracks against TIDAL (gap-fill for albums).
 */
router.post(
    "/match-batch",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        const userId = req.user!.id;
        const parsed = matchBatch.safeParse(req.body);
        if (!parsed.success)
            return sendRouteError(res, 400, "tracks array is required");
        const { tracks } = parsed.data;
        try {
            const matches = await readTidalSession(
                userId,
                checkAccess(res),
                (_current, _retired, listener) =>
                    tidalStreamingService.findMatchesForAlbum(
                        listener,
                        tracks,
                        checkTidalTransport,
                    ),
            );
            if (!matches) return disconnected(res);
            void saveMatches(tracks, matches);
            res.json({ matches });
        } catch (error) {
            if (await handleOutage(res, error)) return;
            authLog.error("Batch match failed");
            sendInternalRouteError(res, "TIDAL batch match failed");
        }
    }),
);

const trackIdSchema = z
    .string()
    .regex(/^[0-9]+$/)
    .transform(Number)
    .pipe(z.int().positive());
type TrackRequest = Request<{ trackId: string }>;
type StreamResponse = Awaited<
    ReturnType<typeof tidalStreamingService.getStreamProxy>
>;

function readTrackRequest(
    req: TrackRequest,
    res: Response,
    signal?: AbortSignal,
) {
    if (req.aborted || res.destroyed || res.writableEnded) return null;
    const trackId = trackIdSchema.safeParse(req.params.trackId);
    if (!trackId.success) {
        sendRouteError(res, 400, "Invalid trackId");
        return null;
    }
    const quality = z.string().optional().safeParse(req.query.quality);
    if (!quality.success) {
        sendRouteError(res, 400, "Invalid quality");
        return null;
    }
    return {
        userId: req.user!.id,
        ready: checkAccess(res, signal),
        signal,
        trackId: trackId.data,
        quality: quality.data,
    };
}

function requestStream<T>(
    track: NonNullable<ReturnType<typeof readTrackRequest>>,
    load: (
        listener: string,
        quality: string,
        retired: AbortSignal,
    ) => Promise<T>,
    discard?: (value: T) => void,
) {
    return readTidalSession(
        track.userId,
        track.ready,
        async (current, retired, listener) => {
            if (track.signal?.aborted) return null;
            const quality =
                track.quality ||
                (await tidalStreamingService.getUserPreferredQuality(
                    track.userId,
                    listener,
                ));
            if (!current() || track.signal?.aborted) return null;
            return load(listener, quality, retired);
        },
        discard,
    );
}

function streamFailure(res: Response) {
    authLog.warn("Upstream stream failed");
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return terminateCommittedStream(res);
    res.removeHeader("Content-Range");
    res.removeHeader("Content-Type");
    sendRouteError(res, 502, "Upstream stream failed");
}

function forwardStream(stream: StreamResponse, res: Response) {
    if (res.destroyed || res.writableEnded) return closeStream(stream);
    try {
        res.status(stream.status);
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Cache-Control", "no-cache");
        const type = stream.headers["content-type"];
        const range = stream.headers["content-range"];
        if (type) res.setHeader("Content-Type", type);
        if (range) res.setHeader("Content-Range", range);
        stream.data.on("error", () => streamFailure(res));
        res.on("close", () => closeStream(stream));
        stream.data.pipe(res);
    } catch (error) {
        closeStream(stream);
        throw error;
    }
}

/**
 * @openapi
 * /api/tidal-streaming/stream-info/{trackId}:
 *   get:
 *     summary: Get TIDAL stream metadata (quality, codec, etc.)
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: trackId
 *         required: true
 *         schema:
 *           type: integer
 *           minimum: 1
 *       - in: query
 *         name: quality
 *         schema:
 *           type: string
 *         description: Desired stream quality (defaults to user preference)
 *     responses:
 *       200:
 *         description: Stream info including quality and codec details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [trackId, quality, acodec, content_type]
 *               properties:
 *                 trackId: { type: integer, minimum: 1 }
 *                 quality: { type: string }
 *                 acodec: { type: string }
 *                 content_type: { type: string }
 *                 bit_depth: { type: number, minimum: 0, nullable: true }
 *                 sample_rate: { type: number, minimum: 0, nullable: true }
 *       400:
 *         description: Invalid trackId or quality
 *       401:
 *         description: Not authenticated or not authenticated to TIDAL
 *       404:
 *         description: TIDAL streaming is not enabled
 *       500:
 *         description: Stream metadata is unavailable or invalid
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * GET /stream-info/:trackId
 * Get stream metadata (quality, codec, etc.)
 */
router.get(
    "/stream-info/:trackId",
    requireAuthOrToken,
    asyncHandler(async (req: TrackRequest, res: Response) => {
        const { signal, dispose } = bindStreamAbort(req, res);
        try {
            const track = readTrackRequest(req, res, signal);
            if (!track) return;
            const info = await requestStream(
                track,
                (listener, quality, retired) =>
                    tidalStreamingService.getStreamInfo(
                        listener,
                        track.trackId,
                        quality,
                        AbortSignal.any([signal, retired]),
                    ),
            );
            if (signal.aborted || res.destroyed || res.writableEnded) return;
            if (!info) return disconnected(res);
            res.json(info);
        } catch (error) {
            if (signal.aborted || res.destroyed || res.writableEnded) return;
            if (await handleOutage(res, error)) return;
            authLog.error("Stream info failed");
            sendInternalRouteError(res, "Failed to get stream info");
        } finally {
            dispose();
        }
    }),
);

/**
 * @openapi
 * /api/tidal-streaming/stream/{trackId}:
 *   get:
 *     summary: Proxy audio stream from TIDAL to the browser
 *     tags: [TIDAL Streaming]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: trackId
 *         required: true
 *         schema:
 *           type: integer
 *           minimum: 1
 *       - in: query
 *         name: quality
 *         schema:
 *           type: string
 *         description: Desired stream quality (defaults to user preference)
 *       - in: header
 *         name: Range
 *         schema:
 *           type: string
 *         description: HTTP range header for partial content
 *     responses:
 *       200:
 *         description: Audio stream data
 *       206:
 *         description: Partial audio stream data (range request)
 *       400:
 *         description: Invalid trackId or quality
 *       401:
 *         description: Not authenticated or not authenticated to TIDAL
 *       404:
 *         description: TIDAL streaming is not enabled
 *       503:
 *         description: TIDAL service is not available
 */
/**
 * GET /stream/:trackId
 * Proxy audio stream from TIDAL to the browser.
 * Uses requireAuthOrToken so the audio element can authenticate
 * via query parameter.
 */
router.get(
    "/stream/:trackId",
    requireAuthOrToken,
    asyncHandler(async (req: TrackRequest, res: Response) => {
        const { signal, dispose } = bindStreamAbort(req, res);
        try {
            const track = readTrackRequest(req, res, signal);
            if (!track) return;
            const stream = await requestStream(
                track,
                (listener, quality) =>
                    tidalStreamingService.getStreamProxy(
                        listener,
                        track.trackId,
                        quality,
                        req.headers.range,
                        signal,
                    ),
                closeStream,
            );
            if (signal.aborted) {
                if (stream) closeStream(stream);
                return;
            }
            if (stream) return forwardStream(stream, res);
            return disconnected(res);
        } catch (error) {
            if (signal.aborted || res.destroyed || res.writableEnded) return;
            if (await handleOutage(res, error)) return;
            authLog.error("Stream proxy failed");
            if (res.headersSent) return terminateCommittedStream(res);
            sendInternalRouteError(res, "Stream failed");
        } finally {
            dispose();
        }
    }),
);

export default router;
