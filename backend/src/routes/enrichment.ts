import { Router } from "express";
import { logger } from "../utils/logger";
import { requireAuth, requireAdmin } from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import { validate } from "../middleware/validate";
import { enrichmentService } from "../services/enrichment";
import {
    getEnrichmentProgress,
    runFullEnrichment,
    reRunArtistsOnly,
    reRunMoodTagsOnly,
    reRunAudioAnalysisOnly,
    reRunVibeEmbeddingsOnly,
    triggerEnrichmentNow,
} from "../workers/unifiedEnrichment";
import {
    enrichmentStateService,
    type EnrichmentState,
} from "../services/enrichmentState";
import {
    enrichmentFailureService,
    type EnrichmentFailure,
} from "../services/enrichmentFailureService";
import { sanitizeEnrichmentErrorSummary } from "../utils/enrichmentErrorSummary";
import {
    musicBrainzService,
    type MusicBrainzArtistSearchResult,
    type MusicBrainzReleaseGroupSearchResult,
} from "../services/musicbrainz";
import { coverArtService } from "../services/coverArt";
import {
    getSystemSettings,
    invalidateSystemSettingsCache,
} from "../utils/systemSettings";
import { rateLimiter } from "../services/rateLimiter";
import { LastFmAccessError } from "../services/lastfmAccess";
import { prisma } from "../utils/db";
import { config } from "../config";
import { sendFeatureDisabled } from "../utils/featureGate";
import { hasMoodTags } from "../utils/moodTagMarkers";
import { parseBoundedInt } from "../utils/queryParams";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { invalidateVibeAnalysis } from "../services/vibeInvalidation";
import {
    applyMetadataOverrides,
    albumMetadataSchema,
    artistMetadataSchema,
    MetadataEntityNotFoundError,
    resetMetadataOverrides,
    trackMetadataSchema,
    type MetadataFieldMap,
} from "../services/metadataOverrideActions";
import {
    applyArtistEnrichmentFields,
    enrichArtistFields,
} from "../services/metadata/artistEnrichmentFields";
import {
    applyAlbumEnrichmentFields,
    enrichAlbumFields,
} from "../services/metadata/albumEnrichmentFields";
const router = Router();
router.use(requireAuth);
const MBID_FORMAT_EXAMPLE = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
const MBID_UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ARTIST_METADATA_FIELDS: MetadataFieldMap = {
    name: { target: "displayName" },
    bio: { target: "userSummary" },
    genres: { target: "userGenres" },
    heroUrl: { target: "userHeroUrl" },
    mbid: { target: "mbid", marksOverride: false },
};
const ALBUM_METADATA_FIELDS: MetadataFieldMap = {
    title: { target: "displayTitle" },
    year: {
        target: "displayYear",
        transform: (value) => parseInt(String(value)),
    },
    genres: { target: "userGenres" },
    coverUrl: { target: "userCoverUrl" },
    rgMbid: { target: "rgMbid", marksOverride: false },
};
const TRACK_METADATA_FIELDS: MetadataFieldMap = {
    title: { target: "displayTitle" },
    trackNo: {
        target: "displayTrackNo",
        transform: (value) => parseInt(String(value)),
    },
};

function isValidMusicBrainzId(value: string): boolean {
    return MBID_UUID_REGEX.test(value);
}

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null || !("code" in error)) {
        return undefined;
    }
    return typeof error.code === "string" ? error.code : undefined;
}

type ClientSafeEnrichmentFailure = Omit<
    EnrichmentFailure,
    "errorMessage" | "metadata"
> & { errorSummary: string | null };

function isFailureEntityType(
    value: unknown,
): value is EnrichmentFailure["entityType"] {
    return (
        value === "artist" ||
        value === "track" ||
        value === "audio" ||
        value === "vibe"
    );
}

function toClientSafeEnrichmentFailure(
    failure: EnrichmentFailure,
): ClientSafeEnrichmentFailure {
    return {
        id: failure.id,
        entityType: failure.entityType,
        entityId: failure.entityId,
        entityName: failure.entityName,
        errorSummary: sanitizeEnrichmentErrorSummary(failure.errorMessage),
        errorCode: failure.errorCode,
        retryCount: failure.retryCount,
        maxRetries: failure.maxRetries,
        firstFailedAt: failure.firstFailedAt,
        lastFailedAt: failure.lastFailedAt,
        skipped: failure.skipped,
        skippedAt: failure.skippedAt,
        resolved: failure.resolved,
        resolvedAt: failure.resolvedAt,
    };
}

/**
 * @openapi
 * /api/enrichment/progress:
 *   get:
 *     summary: Get comprehensive enrichment progress
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Progress data for artists, track tags, and audio analysis
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /enrichment/progress
 * Get comprehensive enrichment progress (artists, track tags, audio analysis)
 */
router.get(
    "/progress",
    asyncHandler(async (req, res) => {
        try {
            const progress = await getEnrichmentProgress();
            res.json(progress);
        } catch (error) {
            logger.error("Get enrichment progress error:", error);
            sendInternalRouteError(res, "Failed to get progress");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/status:
 *   get:
 *     summary: Get detailed enrichment state
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Enrichment state including running, paused, or idle status
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /enrichment/status
 * Get detailed enrichment state (running, paused, etc.)
 */
router.get(
    "/status",
    asyncHandler(async (req, res) => {
        try {
            const state = await enrichmentStateService.getState();
            const idleState: EnrichmentState = {
                status: "idle",
                currentPhase: null,
                lastActivity: new Date().toISOString(),
                artists: { total: 0, completed: 0, failed: 0 },
                tracks: { total: 0, completed: 0, failed: 0 },
                audio: { total: 0, completed: 0, failed: 0, processing: 0 },
            };
            res.json(state || idleState);
        } catch (error) {
            logger.error("Get enrichment status error:", error);
            sendInternalRouteError(res, "Failed to get status");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/pause:
 *   post:
 *     summary: Pause the enrichment process
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Enrichment paused
 *       400:
 *         description: Cannot pause enrichment in current state
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/pause
 * Pause the enrichment process
 */
router.post(
    "/pause",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const state = await enrichmentStateService.pause();
            res.json({
                message: "Enrichment paused",
                state,
            });
        } catch (error: unknown) {
            logger.error("Pause enrichment error:", error);
            res.status(400).json({
                error: "Failed to pause enrichment",
            });
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/resume:
 *   post:
 *     summary: Resume a paused enrichment process
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Enrichment resumed
 *       400:
 *         description: Cannot resume enrichment in current state
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/resume
 * Resume a paused enrichment process
 */
router.post(
    "/resume",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const state = await enrichmentStateService.resume();
            res.json({
                message: "Enrichment resumed",
                state,
            });
        } catch (error: unknown) {
            logger.error("Resume enrichment error:", error);
            res.status(400).json({
                error: "Failed to resume enrichment",
            });
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/stop:
 *   post:
 *     summary: Stop the enrichment process
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Enrichment stopping
 *       400:
 *         description: Cannot stop enrichment in current state
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/stop
 * Stop the enrichment process
 */
router.post(
    "/stop",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const state = await enrichmentStateService.stop();
            res.json({
                message: "Enrichment stopping...",
                state,
            });
        } catch (error: unknown) {
            logger.error("Stop enrichment error:", error);
            res.status(400).json({
                error: "Failed to stop enrichment",
            });
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/full:
 *   post:
 *     summary: Trigger full enrichment of all content
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               forceVibeRebuild:
 *                 type: boolean
 *                 default: false
 *               forceMoodBucketBackfill:
 *                 type: boolean
 *                 default: false
 *     responses:
 *       200:
 *         description: Full enrichment started in background
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/full
 * Trigger full enrichment (re-enriches everything regardless of status)
 * Admin only
 */
router.post(
    "/full",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const forceVibeRebuild = req.body?.forceVibeRebuild === true;
            const forceMoodBucketBackfill =
                req.body?.forceMoodBucketBackfill === true;

            // This runs in the background
            runFullEnrichment({
                forceVibeRebuild,
                forceMoodBucketBackfill,
            }).catch((err) => {
                logger.error("Full enrichment error:", err);
            });

            res.json({
                message: "Full enrichment started",
                description: forceVibeRebuild
                    ? "All artists, track tags, audio analysis, and CLAP embeddings will be re-processed"
                    : "All artists, track tags, and audio analysis will be re-processed",
                forceVibeRebuild,
                forceMoodBucketBackfill,
            });
        } catch (error) {
            logger.error("Trigger full enrichment error:", error);
            sendInternalRouteError(res, "Failed to start full enrichment");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/reset-artists:
 *   post:
 *     summary: Reset and re-run artist enrichment only
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Artist enrichment reset and queued for re-processing
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/reset-artists
 * Reset only artist enrichment (keeps mood tags and audio analysis intact)
 * Admin only - selective re-enrichment for large libraries
 */
router.post(
    "/reset-artists",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const result = await reRunArtistsOnly();

            res.json({
                message: "Artist enrichment reset",
                description: `${result.count} artists queued for re-enrichment`,
                count: result.count,
            });
        } catch (error) {
            logger.error("Reset artists error:", error);
            sendInternalRouteError(res, "Failed to reset artist enrichment");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/reset-mood-tags:
 *   post:
 *     summary: Reset and re-run mood tag enrichment only
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Mood tags reset and queued for re-processing
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       409:
 *         description: Last.fm cannot send the tags again, so the stored tags are kept
 */
/**
 * POST /enrichment/reset-mood-tags
 * Reset only mood tags (keeps artist metadata and audio analysis intact)
 * Admin only - selective re-enrichment for large libraries
 */
router.post(
    "/reset-mood-tags",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const result = await reRunMoodTagsOnly();

            res.json({
                message: "Mood tags reset",
                description: `${result.count} tracks queued for mood tag re-enrichment`,
                count: result.count,
            });
        } catch (error) {
            if (error instanceof LastFmAccessError)
                return sendRouteError(
                    res,
                    409,
                    "Mood tags were kept. Last.fm could not confirm an API key with a Pro subscription.",
                );
            logger.error("Reset mood tags error:", error);
            sendInternalRouteError(res, "Failed to reset mood tags");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/reset-audio-analysis:
 *   post:
 *     summary: Reset and re-run audio analysis only
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Audio analysis reset and queued for re-processing
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Audio analysis feature disabled (AUDIO_ANALYSIS_ENABLED=false)
 */
/**
 * POST /enrichment/reset-audio-analysis
 * Reset only audio analysis (keeps artist metadata and mood tags intact)
 * Admin only - selective re-enrichment for large libraries
 * Gated on config.features.audioAnalysis so disabled deployments never queue
 * analysis work that no consumer will drain.
 */
router.post(
    "/reset-audio-analysis",
    requireAdmin,
    asyncHandler(async (req, res) => {
        if (!config.features.audioAnalysis) {
            sendFeatureDisabled(res);
            return;
        }
        try {
            const queued = await reRunAudioAnalysisOnly();

            res.json({
                message: "Audio analysis reset",
                description: `${queued} tracks queued for audio re-analysis`,
                count: queued,
            });
        } catch (error) {
            logger.error("Reset audio analysis error:", error);
            sendInternalRouteError(res, "Failed to reset audio analysis");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/reset-vibe-embeddings:
 *   post:
 *     summary: Reset and re-run vibe embedding generation only
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Vibe embeddings reset and queued for re-processing
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Audio analysis feature disabled (AUDIO_ANALYSIS_ENABLED=false)
 */
/**
 * POST /enrichment/reset-vibe-embeddings
 * Reset only vibe embeddings (keeps all other enrichment intact)
 * Admin only - selective re-enrichment for large libraries
 * Gated on config.features.audioAnalysis (vibe/CLAP is part of the audio
 * analysis subsystem) so disabled deployments never queue undrained work.
 */
router.post(
    "/reset-vibe-embeddings",
    requireAdmin,
    asyncHandler(async (req, res) => {
        if (!config.features.audioAnalysis) {
            sendFeatureDisabled(res);
            return;
        }
        try {
            const queued = await reRunVibeEmbeddingsOnly();

            res.json({
                message: "Vibe embeddings reset",
                description: `${queued} tracks queued for vibe embedding re-analysis`,
                count: queued,
            });
        } catch (error) {
            logger.error("Reset vibe embeddings error:", error);
            sendInternalRouteError(res, "Failed to reset vibe embeddings");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/repair-covers:
 *   post:
 *     summary: Repair missing cover art by clearing stale cache and re-triggering lookups
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Cover repair initiated
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.post(
    "/repair-covers",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const albumsMissingCovers = await prisma.album.findMany({
                where: {
                    OR: [{ coverUrl: null }, { coverUrl: "" }],
                },
                select: { id: true, rgMbid: true },
            });

            let cacheCleared = 0;
            for (const album of albumsMissingCovers) {
                if (album.rgMbid) {
                    await coverArtService.clearNotFoundCache(album.rgMbid);
                    cacheCleared++;
                }
            }

            res.json({
                message: "Cover repair initiated",
                description: `Found ${albumsMissingCovers.length} albums missing covers, cleared ${cacheCleared} stale cache entries. Covers will be re-fetched on next access.`,
                albumsMissingCovers: albumsMissingCovers.length,
                cacheEntriesCleared: cacheCleared,
            });
        } catch (error) {
            logger.error("Cover repair error:", error);
            sendInternalRouteError(res, "Failed to repair covers");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/sync:
 *   post:
 *     summary: Trigger incremental enrichment sync
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Incremental sync started, processing new and pending items only
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/sync
 * Trigger incremental enrichment (only processes pending items)
 * Fast sync that picks up new content without re-processing everything
 */
router.post(
    "/sync",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const result = await triggerEnrichmentNow();

            res.json({
                message: "Incremental sync started",
                description: "Processing new and pending items only",
                result,
            });
        } catch (error: unknown) {
            logger.error("Trigger sync error:", error);
            sendInternalRouteError(res, "Failed to start sync");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/settings:
 *   get:
 *     summary: Get enrichment settings for the current user
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: User enrichment settings
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /enrichment/settings
 * Get enrichment settings for current user
 */
router.get(
    "/settings",
    asyncHandler(async (req, res) => {
        try {
            const userId = req.user!.id;
            const settings = await enrichmentService.getSettings(userId);
            res.json(settings);
        } catch (error) {
            logger.error("Get enrichment settings error:", error);
            sendInternalRouteError(res, "Failed to get settings");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/settings:
 *   put:
 *     summary: Update enrichment settings for the current user
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: Enrichment settings to update
 *     responses:
 *       200:
 *         description: Updated enrichment settings
 *       401:
 *         description: Not authenticated
 */
/**
 * PUT /enrichment/settings
 * Update enrichment settings for current user
 */
router.put<{ id: string }>(
    "/settings",
    asyncHandler(async (req, res) => {
        try {
            const userId = req.user!.id;
            const settings = await enrichmentService.updateSettings(
                userId,
                req.body,
            );
            res.json(settings);
        } catch (error) {
            logger.error("Update enrichment settings error:", error);
            sendInternalRouteError(res, "Failed to update settings");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/artist/{id}:
 *   post:
 *     summary: Enrich a single artist
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The artist ID
 *     responses:
 *       200:
 *         description: Artist enrichment data with confidence score
 *       400:
 *         description: Enrichment is not enabled
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       404:
 *         description: No enrichment data found
 */
/**
 * POST /enrichment/artist/:id
 * Enrich a single artist
 * Admin only - applies results library-wide and makes outbound metadata API calls
 */
router.post<{ id: string }>(
    "/artist/:id",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const userId = req.user!.id;
            const settings = await enrichmentService.getSettings(userId);

            if (!settings.enabled) {
                return res
                    .status(400)
                    .json({ error: "Enrichment is not enabled" });
            }

            const enrichmentData = await enrichArtistFields(req.params.id);

            if (!enrichmentData) {
                return res
                    .status(404)
                    .json({ error: "No enrichment data found" });
            }

            await applyArtistEnrichmentFields(req.params.id, enrichmentData);

            res.json({
                success: true,
                confidence: enrichmentData.confidence,
                data: enrichmentData,
            });
        } catch (error: unknown) {
            logger.error("Enrich artist error:", error);
            sendInternalRouteError(res, "Failed to enrich artist");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/album/{id}:
 *   post:
 *     summary: Enrich a single album
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The album ID
 *     responses:
 *       200:
 *         description: Album enrichment data with confidence score
 *       400:
 *         description: Enrichment is not enabled
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       404:
 *         description: No enrichment data found
 */
/**
 * POST /enrichment/album/:id
 * Enrich a single album
 * Admin only - applies results library-wide and makes outbound metadata API calls
 */
router.post<{ id: string }>(
    "/album/:id",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const userId = req.user!.id;
            const settings = await enrichmentService.getSettings(userId);

            if (!settings.enabled) {
                return res
                    .status(400)
                    .json({ error: "Enrichment is not enabled" });
            }

            const enrichmentData = await enrichAlbumFields(req.params.id);

            if (!enrichmentData) {
                return res
                    .status(404)
                    .json({ error: "No enrichment data found" });
            }

            await applyAlbumEnrichmentFields(req.params.id, enrichmentData);

            res.json({
                success: true,
                confidence: enrichmentData.confidence,
                data: enrichmentData,
            });
        } catch (error: unknown) {
            logger.error("Enrich album error:", error);
            sendInternalRouteError(res, "Failed to enrich album");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/start:
 *   post:
 *     summary: Start library-wide enrichment in background
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Library enrichment started in background
 *       400:
 *         description: Enrichment is not enabled in settings
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/start
 * Start library-wide enrichment (runs in background)
 * Delegates to the unified enrichment worker for consistent state tracking,
 * failure recording, and pause/stop support.
 */
router.post(
    "/start",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const systemSettings = await prisma.systemSettings.findUnique({
                where: { id: "default" },
                select: { autoEnrichMetadata: true },
            });

            if (!systemSettings?.autoEnrichMetadata) {
                return res.status(400).json({
                    error: "Enrichment is not enabled. Enable it in settings first.",
                });
            }

            // Run via unified worker (handles state, failures, notifications)
            runFullEnrichment().catch((err) => {
                logger.error("Background enrichment failed:", err);
            });

            res.json({
                success: true,
                message: "Library enrichment started in background",
            });
        } catch (error: unknown) {
            logger.error("Start enrichment error:", error);
            sendInternalRouteError(res, "Failed to start enrichment");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/search/musicbrainz/artists:
 *   get:
 *     summary: Search MusicBrainz for artists by name
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *           minLength: 2
 *         description: Artist name search query
 *     responses:
 *       200:
 *         description: List of matching MusicBrainz artists
 *       400:
 *         description: Query must be at least 2 characters
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /enrichment/search/musicbrainz/artists
 * Search MusicBrainz for artists by name.
 * Used by metadata editing workflows to assist MBID correction.
 */
router.get(
    "/search/musicbrainz/artists",
    asyncHandler(async (req, res) => {
        try {
            const query = String(req.query.q || "").trim();
            if (query.length < 2) {
                return res
                    .status(400)
                    .json({ error: "Query must be at least 2 characters" });
            }

            const results = await musicBrainzService.searchArtist(query, 10);
            const artists = results.map(
                (artist: MusicBrainzArtistSearchResult) => ({
                    mbid: artist.id,
                    name: artist.name,
                    disambiguation: artist.disambiguation || null,
                    country: artist.country || null,
                    type: artist.type || null,
                    score:
                        typeof artist.score === "number"
                            ? artist.score
                            : Number.parseInt(artist.score || "0", 10),
                }),
            );

            res.json({ artists });
        } catch (error: unknown) {
            logger.error("MusicBrainz artist search error:", error);
            sendInternalRouteError(res, "Search failed");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/search/musicbrainz/release-groups:
 *   get:
 *     summary: Search MusicBrainz for release groups by title
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *           minLength: 2
 *         description: Release group title search query
 *       - in: query
 *         name: artist
 *         schema:
 *           type: string
 *         description: Optional artist name to constrain results
 *     responses:
 *       200:
 *         description: List of matching MusicBrainz release groups
 *       400:
 *         description: Query must be at least 2 characters
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /enrichment/search/musicbrainz/release-groups
 * Search MusicBrainz for release groups by title (optionally constrained by artist).
 * Used by metadata editing workflows to assist release-group MBID correction.
 */
router.get(
    "/search/musicbrainz/release-groups",
    asyncHandler(async (req, res) => {
        try {
            const query = String(req.query.q || "").trim();
            const artistName = String(req.query.artist || "").trim();

            if (query.length < 2) {
                return res
                    .status(400)
                    .json({ error: "Query must be at least 2 characters" });
            }

            const releaseGroups = await musicBrainzService.searchReleaseGroups(
                query,
                artistName || undefined,
                10,
            );

            const albums = releaseGroups.map(
                (rg: MusicBrainzReleaseGroupSearchResult) => ({
                    rgMbid: rg.id,
                    title: rg.title,
                    primaryType: rg["primary-type"] || "Album",
                    secondaryTypes: rg["secondary-types"] || [],
                    firstReleaseDate: rg["first-release-date"] || null,
                    artistCredit:
                        rg["artist-credit"]
                            ?.map(
                                (credit) => credit.name || credit.artist?.name,
                            )
                            .filter(Boolean)
                            .join(", ") || "Unknown Artist",
                    score:
                        typeof rg.score === "number"
                            ? rg.score
                            : Number.parseInt(rg.score || "0", 10),
                }),
            );

            res.json({ albums });
        } catch (error: unknown) {
            logger.error("MusicBrainz release-group search error:", error);
            sendInternalRouteError(res, "Search failed");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/failures:
 *   get:
 *     summary: Get all enrichment failures with filtering (admin only)
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: entityType
 *         schema:
 *           type: string
 *           enum: [artist, track, audio, vibe]
 *         description: Filter by entity type
 *       - in: query
 *         name: includeSkipped
 *         schema:
 *           type: string
 *           enum: ["true", "false"]
 *         description: Include skipped failures
 *       - in: query
 *         name: includeResolved
 *         schema:
 *           type: string
 *           enum: ["true", "false"]
 *         description: Include resolved failures
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 100
 *           minimum: 1
 *           maximum: 100
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *           minimum: 0
 *           maximum: 1000000
 *     responses:
 *       200:
 *         description: List of enrichment failures
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * GET /enrichment/failures
 * Get all enrichment failures with filtering (admin only)
 */
router.get(
    "/failures",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const {
                entityType,
                includeSkipped,
                includeResolved,
                limit,
                offset,
            } = req.query;

            const options: Parameters<
                typeof enrichmentFailureService.getFailures
            >[0] = {};
            if (isFailureEntityType(entityType)) {
                options.entityType = entityType;
            }
            if (includeSkipped === "true") options.includeSkipped = true;
            if (includeResolved === "true") options.includeResolved = true;
            options.limit = parseBoundedInt(req.query.limit, 100, 1, 100);
            options.offset = parseBoundedInt(req.query.offset, 0, 0, 1_000_000);

            const result = await enrichmentFailureService.getFailures(options);
            res.json({
                failures: result.failures.map(toClientSafeEnrichmentFailure),
                total: result.total,
            });
        } catch (error) {
            logger.error("Get failures error:", error);
            sendInternalRouteError(res, "Failed to get failures");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/failures/counts:
 *   get:
 *     summary: Get enrichment failure counts by type (admin only)
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Failure counts grouped by entity type
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * GET /enrichment/failures/counts
 * Get failure counts by type (admin only)
 */
router.get(
    "/failures/counts",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const counts = await enrichmentFailureService.getFailureCounts();
            res.json(counts);
        } catch (error) {
            logger.error("Get failure counts error:", error);
            sendInternalRouteError(res, "Failed to get failure counts");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/failures/reconcile:
 *   post:
 *     summary: Reconcile unresolved enrichment failures with live entity state
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Number of failure rows checked and resolved
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/failures/reconcile
 * Reconcile stale failure records with authoritative live state (admin only)
 */
router.post(
    "/failures/reconcile",
    requireAdmin,
    asyncHandler(async (_req, res) => {
        try {
            const result =
                await enrichmentFailureService.reconcileWithLiveState();
            res.json(result);
        } catch (error) {
            logger.error("Reconcile enrichment failures error:", error);
            sendInternalRouteError(res, "Failed to reconcile failures");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/retry:
 *   post:
 *     summary: Retry specific failed enrichment items
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ids]
 *             properties:
 *               ids:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of failure record IDs to retry
 *     responses:
 *       200:
 *         description: Items queued for retry
 *       400:
 *         description: Must provide array of failure IDs
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/retry
 * Retry specific failed items
 */
router.post(
    "/retry",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const { ids } = req.body;

            if (!ids || !Array.isArray(ids) || ids.length === 0) {
                return res
                    .status(400)
                    .json({ error: "Must provide array of failure IDs" });
            }

            // Reset retry count for these failures
            await enrichmentFailureService.resetRetryCount(ids);

            // Get the failures to determine what to retry
            const failures = await Promise.all(
                ids.map((id) => enrichmentFailureService.getFailure(id)),
            );

            // Group by type and trigger appropriate re-enrichment
            let queued = 0;
            let skipped = 0;

            for (const failure of failures) {
                if (!failure) continue;

                try {
                    if (failure.entityType === "artist") {
                        // Check if artist still exists
                        const artist = await prisma.artist.findUnique({
                            where: { id: failure.entityId },
                            select: { id: true },
                        });

                        if (!artist) {
                            // Entity was deleted - mark failure as resolved
                            await enrichmentFailureService.resolveFailures([
                                failure.id,
                            ]);
                            skipped++;
                            continue;
                        }

                        // Reset artist enrichment status
                        await prisma.artist.update({
                            where: { id: failure.entityId },
                            data: { enrichmentStatus: "pending" },
                        });
                        queued++;
                    } else if (failure.entityType === "track") {
                        // Check if track still exists
                        const track = await prisma.track.findUnique({
                            where: { id: failure.entityId },
                            select: { id: true, lastfmTags: true },
                        });

                        // Entity was deleted or got its tags in the meantime
                        if (!track || hasMoodTags(track.lastfmTags)) {
                            await enrichmentFailureService.resolveFailures([
                                failure.id,
                            ]);
                            skipped++;
                            continue;
                        }

                        // Reset track tag status, unless a lookup has just
                        // written tags
                        const { count } = await prisma.track.updateMany({
                            where: {
                                id: failure.entityId,
                                OR: [
                                    {
                                        lastfmTags: {
                                            equals: track.lastfmTags,
                                        },
                                    },
                                    { lastfmTags: { equals: null } },
                                ],
                            },
                            data: { lastfmTags: [] },
                        });
                        if (count > 0) queued++;
                        else skipped++;
                    } else if (failure.entityType === "audio") {
                        // Check if track still exists
                        const track = await prisma.track.findUnique({
                            where: { id: failure.entityId },
                            select: { id: true },
                        });

                        if (!track) {
                            // Entity was deleted - mark failure as resolved
                            await enrichmentFailureService.resolveFailures([
                                failure.id,
                            ]);
                            skipped++;
                            continue;
                        }

                        // Reset audio analysis status
                        await prisma.track.update({
                            where: { id: failure.entityId },
                            data: {
                                analysisStatus: "pending",
                                analysisError: null,
                                analysisRetryCount: 0,
                                analysisStartedAt: null,
                            },
                        });
                        queued++;
                    } else if (failure.entityType === "vibe") {
                        const track = await prisma.track.findUnique({
                            where: { id: failure.entityId },
                            select: { id: true },
                        });

                        if (!track) {
                            await enrichmentFailureService.resolveFailures([
                                failure.id,
                            ]);
                            skipped++;
                            continue;
                        }

                        const reset = await invalidateVibeAnalysis(
                            prisma,
                            { id: failure.entityId },
                            new Date(),
                        );
                        if (reset === 1) queued++;
                        else skipped++;
                    }
                } catch (error) {
                    logger.error(
                        `Failed to reset ${failure.entityType} ${failure.entityId}:`,
                        error,
                    );
                    // Don't re-throw - continue processing other failures
                }
            }

            res.json({
                message: `Queued ${queued} items for retry, ${skipped} skipped (entities no longer exist)`,
                queued,
                skipped,
            });
        } catch (error: unknown) {
            logger.error("Retry failures error:", error);
            sendInternalRouteError(res, "Failed to retry failures");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/skip:
 *   post:
 *     summary: Skip specific enrichment failures
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ids]
 *             properties:
 *               ids:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of failure record IDs to skip
 *     responses:
 *       200:
 *         description: Failures marked as skipped
 *       400:
 *         description: Must provide array of failure IDs
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * POST /enrichment/skip
 * Skip specific failures (won't retry automatically)
 */
router.post(
    "/skip",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const { ids } = req.body;

            if (!ids || !Array.isArray(ids) || ids.length === 0) {
                return res
                    .status(400)
                    .json({ error: "Must provide array of failure IDs" });
            }

            const count = await enrichmentFailureService.skipFailures(ids);
            res.json({
                message: `Skipped ${count} failures`,
                count,
            });
        } catch (error: unknown) {
            logger.error("Skip failures error:", error);
            sendInternalRouteError(res, "Failed to skip failures");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/failures:
 *   delete:
 *     summary: Clear all unresolved enrichment failures
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: entityType
 *         schema:
 *           type: string
 *           enum: [artist, track, audio]
 *         description: Optional filter to clear failures of a specific type only
 *     responses:
 *       200:
 *         description: Failures cleared
 *       400:
 *         description: Invalid entityType
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * DELETE /enrichment/failures
 * Clear all unresolved failures (optionally filtered by type)
 */
router.delete(
    "/failures",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const entityType = req.query.entityType as
                "artist" | "track" | "audio" | undefined;

            if (
                entityType &&
                !["artist", "track", "audio"].includes(entityType)
            ) {
                return res.status(400).json({ error: "Invalid entityType" });
            }

            const count =
                await enrichmentFailureService.clearAllFailures(entityType);

            res.json({
                message: `Cleared ${count} failure${count !== 1 ? "s" : ""}`,
                count,
            });
        } catch (error: unknown) {
            logger.error("Clear all failures error:", error);
            sendInternalRouteError(res, "Failed to clear failures");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/failures/{id}:
 *   delete:
 *     summary: Delete a specific enrichment failure record
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The failure record ID
 *     responses:
 *       200:
 *         description: Failure deleted
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * DELETE /enrichment/failures/:id
 * Delete a specific failure record
 */
router.delete<{ id: string }>(
    "/failures/:id",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const count = await enrichmentFailureService.deleteFailures([
                req.params.id,
            ]);
            res.json({
                message: "Failure deleted",
                count,
            });
        } catch (error: unknown) {
            logger.error("Delete failure error:", error);
            sendInternalRouteError(res, "Failed to delete failure");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/artists/{id}/metadata:
 *   put:
 *     summary: Update artist metadata manually (non-destructive overrides)
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The artist ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               bio:
 *                 type: string
 *               genres:
 *                 type: array
 *                 items:
 *                   type: string
 *               heroUrl:
 *                 type: string
 *               mbid:
 *                 type: string
 *                 description: MusicBrainz artist ID (UUID format)
 *     responses:
 *       200:
 *         description: Updated artist with override metadata
 *       400:
 *         description: Invalid MusicBrainz ID format
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Artist not found
 *       409:
 *         description: MusicBrainz ID conflict with another artist
 */
/**
 * PUT /enrichment/artists/:id/metadata
 * Update artist metadata manually (non-destructive overrides)
 * User edits are stored as overrides; canonical data preserved for API lookups
 */
router.put<{ id: string }>(
    "/artists/:id/metadata",
    validate({ body: artistMetadataSchema }),
    asyncHandler(async (req, res) => {
        try {
            const body = (req.valid?.body ?? req.body) as Record<
                string,
                unknown
            >;
            const overrideBody = { ...body };
            const { mbid } = body;

            // MBID changes are canonical-link corrections (not override fields).
            if (mbid !== undefined) {
                if (typeof mbid !== "string") {
                    return res.status(400).json({
                        error: "Invalid MusicBrainz ID format",
                        code: "INVALID_MBID_FORMAT",
                        field: "mbid",
                        expectedFormat: MBID_FORMAT_EXAMPLE,
                    });
                }

                const normalizedMbid = mbid.trim();
                if (normalizedMbid) {
                    // Only validate strict UUID format when the value is actually being changed.
                    // Existing temporary MBIDs should not block unrelated override edits.
                    const existingArtist = await prisma.artist.findUnique({
                        where: { id: req.params.id },
                        select: { mbid: true },
                    });

                    if (!existingArtist) {
                        return sendRouteError(
                            res,
                            404,
                            "Artist not found (the artist may have been deleted)",
                        );
                    }

                    if (
                        existingArtist.mbid !== normalizedMbid &&
                        !isValidMusicBrainzId(normalizedMbid)
                    ) {
                        return res.status(400).json({
                            error: "Invalid MusicBrainz ID format",
                            code: "INVALID_MBID_FORMAT",
                            field: "mbid",
                            expectedFormat: MBID_FORMAT_EXAMPLE,
                        });
                    }

                    if (existingArtist.mbid !== normalizedMbid) {
                        const conflictingArtist = await prisma.artist.findFirst(
                            {
                                where: {
                                    mbid: normalizedMbid,
                                    id: { not: req.params.id },
                                },
                                select: { id: true },
                            },
                        );

                        if (conflictingArtist) {
                            return res.status(409).json({
                                error: "MusicBrainz ID is already used by another artist",
                                code: "MBID_CONFLICT",
                                field: "mbid",
                                hint: "Use MusicBrainz lookup to pick the correct artist MBID",
                            });
                        }

                        overrideBody.mbid = normalizedMbid;
                    } else {
                        delete overrideBody.mbid;
                    }
                } else {
                    delete overrideBody.mbid;
                }
            }

            const artist = await applyMetadataOverrides(
                { type: "artist", id: req.params.id },
                overrideBody,
                ARTIST_METADATA_FIELDS,
            );

            res.json(artist);
        } catch (error: unknown) {
            if (getErrorCode(error) === "P2002") {
                return res.status(409).json({
                    error: "MusicBrainz ID is already used by another artist",
                    code: "MBID_CONFLICT",
                    field: "mbid",
                    hint: "Use MusicBrainz lookup to pick the correct artist MBID",
                });
            }
            logger.error("Update artist metadata error:", error);
            sendInternalRouteError(res, "Failed to update artist");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/albums/{id}/metadata:
 *   put:
 *     summary: Update album metadata manually (non-destructive overrides)
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The album ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *               year:
 *                 type: integer
 *               genres:
 *                 type: array
 *                 items:
 *                   type: string
 *               coverUrl:
 *                 type: string
 *               rgMbid:
 *                 type: string
 *                 description: MusicBrainz release-group ID (UUID format)
 *     responses:
 *       200:
 *         description: Updated album with override metadata
 *       400:
 *         description: Invalid release-group MBID format
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Album not found
 *       409:
 *         description: Release-group MBID conflict with another album
 */
/**
 * PUT /enrichment/albums/:id/metadata
 * Update album metadata manually (non-destructive overrides)
 * User edits are stored as overrides; canonical data preserved for API lookups
 */
router.put<{ id: string }>(
    "/albums/:id/metadata",
    validate({ body: albumMetadataSchema }),
    asyncHandler(async (req, res) => {
        try {
            const body = (req.valid?.body ?? req.body) as Record<
                string,
                unknown
            >;
            const overrideBody = { ...body };
            const { rgMbid } = body;
            const normalizedRgMbid =
                typeof rgMbid === "string" && rgMbid.trim()
                    ? rgMbid.trim()
                    : null;
            if (normalizedRgMbid) {
                overrideBody.rgMbid = normalizedRgMbid;
            } else {
                delete overrideBody.rgMbid;
            }
            let existingAlbum: { rgMbid: string } | null = null;

            if (normalizedRgMbid) {
                existingAlbum = await prisma.album.findUnique({
                    where: { id: req.params.id },
                    select: { rgMbid: true },
                });

                if (!existingAlbum) {
                    return sendRouteError(
                        res,
                        404,
                        "Album not found (the album may have been deleted)",
                    );
                }

                if (existingAlbum.rgMbid !== normalizedRgMbid) {
                    if (!isValidMusicBrainzId(normalizedRgMbid)) {
                        return res.status(400).json({
                            error: "Invalid release-group MBID format",
                            code: "INVALID_RG_MBID_FORMAT",
                            field: "rgMbid",
                            expectedFormat: MBID_FORMAT_EXAMPLE,
                        });
                    }

                    const conflictingAlbum = await prisma.album.findFirst({
                        where: {
                            rgMbid: normalizedRgMbid,
                            id: { not: req.params.id },
                        },
                        select: { id: true },
                    });

                    if (conflictingAlbum) {
                        return res.status(409).json({
                            error: "Release-group MBID is already used by another album",
                            code: "RG_MBID_CONFLICT",
                            field: "rgMbid",
                            hint: "Use MusicBrainz lookup to pick the correct release-group MBID",
                        });
                    }
                }
            }

            const album = await applyMetadataOverrides(
                { type: "album", id: req.params.id },
                overrideBody,
                ALBUM_METADATA_FIELDS,
            );

            res.json(album);
        } catch (error: unknown) {
            if (getErrorCode(error) === "P2002") {
                return res.status(409).json({
                    error: "Release-group MBID is already used by another album",
                    code: "RG_MBID_CONFLICT",
                    field: "rgMbid",
                    hint: "Use MusicBrainz lookup to pick the correct release-group MBID",
                });
            }
            logger.error("Update album metadata error:", error);
            sendInternalRouteError(res, "Failed to update album");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/tracks/{id}/metadata:
 *   put:
 *     summary: Update track metadata manually (non-destructive overrides)
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The track ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *               trackNo:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Updated track with override metadata
 *       401:
 *         description: Not authenticated
 */
/**
 * PUT /enrichment/tracks/:id/metadata
 * Update track metadata manually (non-destructive overrides)
 * User edits are stored as overrides; canonical data preserved
 */
router.put<{ id: string }>(
    "/tracks/:id/metadata",
    validate({ body: trackMetadataSchema }),
    asyncHandler(async (req, res) => {
        try {
            const track = await applyMetadataOverrides(
                { type: "track", id: req.params.id },
                (req.valid?.body ?? req.body) as Record<string, unknown>,
                TRACK_METADATA_FIELDS,
            );

            res.json(track);
        } catch (error: unknown) {
            logger.error("Update track metadata error:", error);
            sendInternalRouteError(res, "Failed to update track");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/artists/{id}/reset:
 *   post:
 *     summary: Reset artist metadata to canonical values
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The artist ID
 *     responses:
 *       200:
 *         description: Artist metadata reset to original values
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Artist not found
 */
/**
 * POST /enrichment/artists/:id/reset
 * Reset artist metadata to canonical values (clear all user overrides)
 */
router.post(
    "/artists/:id/reset",
    asyncHandler(async (req, res) => {
        try {
            const artist = await resetMetadataOverrides({
                type: "artist",
                id: req.params.id,
            });

            res.json({
                message: "Artist metadata reset to original values",
                artist,
            });
        } catch (error: unknown) {
            if (
                error instanceof MetadataEntityNotFoundError ||
                (typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    error.code === "P2025")
            ) {
                return sendRouteError(
                    res,
                    404,
                    "Artist not found (the artist may have been deleted)",
                );
            }
            logger.error("Reset artist metadata error:", error);
            sendInternalRouteError(res, "Failed to reset artist metadata");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/albums/{id}/reset:
 *   post:
 *     summary: Reset album metadata to canonical values
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The album ID
 *     responses:
 *       200:
 *         description: Album metadata reset to original values
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Album not found
 */
/**
 * POST /enrichment/albums/:id/reset
 * Reset album metadata to canonical values (clear all user overrides)
 */
router.post(
    "/albums/:id/reset",
    asyncHandler(async (req, res) => {
        try {
            const album = await resetMetadataOverrides({
                type: "album",
                id: req.params.id,
            });

            res.json({
                message: "Album metadata reset to original values",
                album,
            });
        } catch (error: unknown) {
            if (
                error instanceof MetadataEntityNotFoundError ||
                (typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    error.code === "P2025")
            ) {
                return sendRouteError(
                    res,
                    404,
                    "Album not found (the album may have been deleted)",
                );
            }
            logger.error("Reset album metadata error:", error);
            sendInternalRouteError(res, "Failed to reset album metadata");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/tracks/{id}/reset:
 *   post:
 *     summary: Reset track metadata to canonical values
 *     description: >-
 *       Deliberately user-level (no admin gate), like the sibling
 *       metadata-override routes (the metadata PUTs and entity resets):
 *       it clears only the display-override columns (displayTitle,
 *       displayTrackNo, hasUserOverrides) behind the metadata editor
 *       available to every authenticated user. It cannot touch enrichment
 *       pipeline state, which is controlled by the admin-gated job routes
 *       in this router.
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: The track ID
 *     responses:
 *       200:
 *         description: Track metadata reset to original values
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Track not found
 */
/**
 * POST /enrichment/tracks/:id/reset
 * Reset track metadata to canonical values (clear all user overrides)
 */
router.post(
    "/tracks/:id/reset",
    asyncHandler(async (req, res) => {
        try {
            const track = await resetMetadataOverrides({
                type: "track",
                id: req.params.id,
            });

            res.json({
                message: "Track metadata reset to original values",
                track,
            });
        } catch (error: unknown) {
            if (
                error instanceof MetadataEntityNotFoundError ||
                (typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    error.code === "P2025")
            ) {
                return sendRouteError(
                    res,
                    404,
                    "Track not found (the track may have been deleted)",
                );
            }
            logger.error("Reset track metadata error:", error);
            sendInternalRouteError(res, "Failed to reset track metadata");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/concurrency:
 *   get:
 *     summary: Get enrichment concurrency configuration
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Current concurrency setting and estimated processing speeds
 *       401:
 *         description: Not authenticated
 */
/**
 * GET /enrichment/concurrency
 * Get current enrichment concurrency configuration
 */
router.get(
    "/concurrency",
    asyncHandler(async (req, res) => {
        try {
            const settings = await getSystemSettings();
            const concurrency = settings?.enrichmentConcurrency || 1;

            // Calculate estimated speeds based on concurrency
            const artistsPerMin = Math.round(10 * concurrency);
            const tracksPerMin = Math.round(60 * concurrency);

            res.json({
                concurrency,
                estimatedSpeed: `~${artistsPerMin} artists/min, ~${tracksPerMin} tracks/min`,
                artistsPerMin,
                tracksPerMin,
            });
        } catch (error) {
            logger.error("Failed to get enrichment settings:", error);
            sendInternalRouteError(res, "Failed to get enrichment settings");
        }
    }),
);

/**
 * @openapi
 * /api/enrichment/concurrency:
 *   put:
 *     summary: Update enrichment concurrency configuration
 *     tags: [Enrichment]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [concurrency]
 *             properties:
 *               concurrency:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 5
 *     responses:
 *       200:
 *         description: Concurrency updated with estimated processing speeds
 *       400:
 *         description: Missing or invalid concurrency parameter
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
/**
 * PUT /enrichment/concurrency
 * Update enrichment concurrency configuration
 */
router.put(
    "/concurrency",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const { concurrency } = req.body;

            if (!concurrency || typeof concurrency !== "number") {
                return res.status(400).json({
                    error: "Missing or invalid 'concurrency' parameter",
                });
            }

            // Clamp concurrency to 1-5
            const clampedConcurrency = Math.max(
                1,
                Math.min(5, Math.floor(concurrency)),
            );

            // Update system settings in database
            await prisma.systemSettings.upsert({
                where: { id: "default" },
                create: {
                    id: "default",
                    enrichmentConcurrency: clampedConcurrency,
                },
                update: {
                    enrichmentConcurrency: clampedConcurrency,
                },
            });

            // Invalidate cache so next read gets fresh value
            invalidateSystemSettingsCache();

            // Update rate limiter concurrency multiplier
            rateLimiter.updateConcurrencyMultiplier(clampedConcurrency);

            // Calculate estimated speeds
            const artistsPerMin = Math.round(10 * clampedConcurrency);
            const tracksPerMin = Math.round(60 * clampedConcurrency);

            logger.debug(
                `[Enrichment Settings] Updated concurrency to ${clampedConcurrency}`,
            );

            res.json({
                concurrency: clampedConcurrency,
                estimatedSpeed: `~${artistsPerMin} artists/min, ~${tracksPerMin} tracks/min`,
                artistsPerMin,
                tracksPerMin,
            });
        } catch (error) {
            logger.error("Failed to update enrichment settings:", error);
            sendInternalRouteError(res, "Failed to update enrichment settings");
        }
    }),
);

export default router;
