import express from "express";
import { logger } from "../utils/logger";
import { prisma, Prisma } from "../utils/db";
import { requireAuth } from "../middleware/auth";
import { playbackStateLimiter } from "../middleware/rateLimiter";
import { publishSocialPresenceUpdate } from "../services/socialPresenceEvents";
import {
    normalizeCanonicalMediaProviderIdentity,
    toLegacyStreamFields,
} from "@soundspan/media-metadata-contract";
import { isForeignKeyViolationOn } from "../utils/prismaErrors";
import { sendRouteError, sendRouteFailure } from "../utils/routeErrorResponse";
import type { PlaybackState } from "@prisma/client";
import { findPlaybackContinuation } from "../services/playbackContinuation";
import {
    isSameListening,
    MAX_SAVED_QUEUE_ITEMS,
    type SnapshotIdentity,
} from "../services/playbackContinuationPolicy";
import {
    parsePlaybackActivity,
    parseReceivingDeviceId,
    parseSavedQueueDetails,
    resolveMediaId,
    type PlaybackActivity,
} from "./playbackStateRequest";

const router = express.Router();
const PLAYBACK_STATE_AUDIOBOOK_FK = "PlaybackState_audiobookId_fkey";

type PlaybackStateUpsertArgs = {
    where: Prisma.PlaybackStateWhereUniqueInput;
    update: Prisma.PlaybackStateUncheckedUpdateInput;
    create: Prisma.PlaybackStateUncheckedCreateInput;
};

/** Repeat a write once without its audiobook when that book was deleted concurrently. */
async function retryWithoutAudiobook<T>(
    write: (override: { audiobookId?: null }) => Promise<T>,
): Promise<T> {
    try {
        return await write({});
    } catch (error: unknown) {
        if (!isForeignKeyViolationOn(error, PLAYBACK_STATE_AUDIOBOOK_FK)) {
            throw error;
        }
        return write({ audiobookId: null });
    }
}

function upsertPlaybackStateWithAudiobookRetry(args: PlaybackStateUpsertArgs) {
    return retryWithoutAudiobook((override) =>
        prisma.playbackState.upsert({
            ...args,
            update: { ...args.update, ...override },
            create: { ...args.create, ...override },
        }),
    );
}

/**
 * Copies the legacy row to a device that has none. A save that creates the
 * device row first wins, so the copy never replaces it.
 */
async function copyLegacyState(legacyState: PlaybackState, deviceId: string) {
    const { userId } = legacyState;
    const { count } = await retryWithoutAudiobook((override) =>
        prisma.playbackState.createMany({
            data: {
                userId,
                deviceId,
                playbackType: legacyState.playbackType,
                trackId: legacyState.trackId,
                audiobookId: legacyState.audiobookId,
                podcastId: legacyState.podcastId,
                queue: legacyState.queue ?? Prisma.DbNull,
                currentIndex: legacyState.currentIndex,
                isShuffle: legacyState.isShuffle,
                isPlaying: legacyState.isPlaying,
                currentTime: legacyState.currentTime,
                ...override,
            },
            skipDuplicates: true,
        }),
    );
    if (count > 0) return legacyState;
    const saved = await prisma.playbackState.findUnique({
        where: { userId_deviceId: { userId, deviceId } },
    });
    return saved ?? legacyState;
}

function getPlaybackDeviceId(req: express.Request): string {
    const raw = req.header("X-Playback-Device-Id") || "legacy";
    const trimmed = raw.trim();
    if (!trimmed) return "legacy";
    // Keep identifiers bounded to avoid untrusted oversized header values
    return trimmed.substring(0, 128);
}

function sanitizeOptionalString(
    value: unknown,
    maxLen: number,
): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.substring(0, maxLen);
}

/**
 * Sanitizes a podcast-episode queue item from a mixed-media queue payload.
 * Episode entries are flagged with `itemType: "episode"` and identified by a
 * composite "podcastId:episodeId" id; missing podcastId/episodeId fields are
 * derived from the composite id. Returns null when the identity is unusable.
 */
function sanitizeEpisodeQueueItem(item: any): Record<string, unknown> | null {
    const id = String(item.id || "");
    const [idPodcastId = "", idEpisodeId = ""] = id.split(":");
    const podcastId = String(item.podcastId || idPodcastId || "").substring(
        0,
        128,
    );
    const episodeId = String(item.episodeId || idEpisodeId || "").substring(
        0,
        128,
    );
    if (!podcastId || !episodeId) return null;

    return {
        itemType: "episode",
        id: `${podcastId}:${episodeId}`,
        title: String(item.title || "Unknown").substring(0, 500),
        podcastTitle: String(item.podcastTitle || "").substring(0, 500),
        podcastId,
        episodeId,
        coverUrl: item.coverUrl
            ? String(item.coverUrl).substring(0, 1000)
            : null,
        duration: Number(item.duration) || 0,
    };
}

/**
 * Sanitizes a music-track queue item, keeping only the essential fields to
 * reduce JSON size. Items without an `itemType` are treated as tracks
 * (legacy clients) and tagged with `itemType: "track"`.
 */
function sanitizeTrackQueueItem(item: any): Record<string, unknown> {
    const provider = normalizeCanonicalMediaProviderIdentity({
        mediaSource: item.mediaSource,
        streamSource: item.streamSource,
        sourceType: item.sourceType,
        providerTrackId: item.provider?.providerTrackId ?? item.providerTrackId,
        tidalTrackId: item.provider?.tidalTrackId ?? item.tidalTrackId,
        youtubeVideoId: item.provider?.youtubeVideoId ?? item.youtubeVideoId,
        youtubeAudioFormat:
            item.provider?.youtubeAudioFormat ?? item.youtubeAudioFormat,
    });
    const sanitizedProvider = {
        source: provider.source,
        ...(sanitizeOptionalString(provider.providerTrackId, 128)
            ? {
                  providerTrackId: sanitizeOptionalString(
                      provider.providerTrackId,
                      128,
                  ),
              }
            : {}),
        ...(typeof provider.tidalTrackId === "number" &&
        Number.isFinite(provider.tidalTrackId)
            ? { tidalTrackId: provider.tidalTrackId }
            : {}),
        ...(sanitizeOptionalString(provider.youtubeVideoId, 64)
            ? {
                  youtubeVideoId: sanitizeOptionalString(
                      provider.youtubeVideoId,
                      64,
                  ),
              }
            : {}),
        ...(provider.youtubeAudioFormat
            ? { youtubeAudioFormat: provider.youtubeAudioFormat }
            : {}),
    };

    return {
        itemType: "track",
        mediaSource: provider.source,
        provider: sanitizedProvider,
        ...toLegacyStreamFields(provider),
        id: String(item.id || ""),
        title: String(item.title || "Unknown").substring(0, 500),
        duration: Number(item.duration) || 0,
        artist: item.artist
            ? {
                  id: String(item.artist.id || ""),
                  name: String(item.artist.name || "Unknown").substring(0, 200),
              }
            : null,
        album: item.album
            ? {
                  id: String(item.album.id || ""),
                  title: String(item.album.title || "Unknown").substring(
                      0,
                      500,
                  ),
                  coverArt: item.album.coverArt
                      ? String(item.album.coverArt).substring(0, 1000)
                      : null,
              }
            : null,
    };
}

/**
 * Keeps the essential fields of at most 100 queue items to reduce JSON size.
 * Returns null when nothing usable remains.
 */
function sanitizeQueue(queue: any[]): any[] | null {
    if (queue.length === 0) return null;
    try {
        const items = queue
            .slice(0, MAX_SAVED_QUEUE_ITEMS)
            .filter((item: any) => item && item.id)
            .map((item: any) =>
                // Mixed-media queues: podcast episode entries are persisted
                // in their own compact shape.
                item.itemType === "episode"
                    ? sanitizeEpisodeQueueItem(item)
                    : sanitizeTrackQueueItem(item),
            )
            .filter((item: Record<string, unknown> | null) => item !== null);
        return items.length > 0 ? items : null;
    } catch (sanitizeError: any) {
        logger.error(
            "[PlaybackState] Queue sanitization failed:",
            sanitizeError?.message,
        );
        return null;
    }
}

/**
 * Resolves the playback time of a save that does not play. Undefined keeps the
 * stored value. A row without a playback time stays that way: rows copied from
 * "legacy" or saved by a group can claim to be playing without any playback
 * on this device. An unrelated queue, such as one from an idle tab, does not
 * inherit the time.
 */
async function resolveStoppedAt(
    userId: string,
    deviceId: string,
    activity: PlaybackActivity,
    saved: SnapshotIdentity,
): Promise<Date | null | undefined> {
    const stored = await prisma.playbackState.findUnique({
        where: { userId_deviceId: { userId, deviceId } },
        select: {
            isPlaying: true,
            lastPlayedAt: true,
            trackId: true,
            podcastId: true,
            audiobookId: true,
            queue: true,
        },
    });
    if (!stored?.lastPlayedAt) return undefined;
    const played = { mediaId: resolveMediaId(stored), queue: stored.queue };
    if (!isSameListening(played, saved)) return null;
    return activity === "paused" && stored.isPlaying ? new Date() : undefined;
}

async function resolveLastPlayedAt(
    userId: string,
    deviceId: string,
    activity: PlaybackActivity,
    saved: SnapshotIdentity,
): Promise<Date | null | undefined> {
    if (activity === "group") return null;
    if (activity === "playing") return new Date();
    return resolveStoppedAt(userId, deviceId, activity, saved);
}

/** Columns that let another device continue this queue. Omitted keys keep their stored value. */
async function buildContinuationFields(
    userId: string,
    deviceId: string,
    body: Record<string, unknown>,
    savedQueue: readonly unknown[] | null | undefined,
) {
    const lastPlayedAt = await resolveLastPlayedAt(
        userId,
        deviceId,
        parsePlaybackActivity(body),
        { mediaId: resolveMediaId(body), queue: savedQueue },
    );
    const time = lastPlayedAt === undefined ? {} : { lastPlayedAt };
    if (savedQueue === undefined) return time;
    // These describe the stored queue, so they change together with it.
    const { shuffleOrder, isMixedQueue } = parseSavedQueueDetails(
        body,
        savedQueue?.length ?? 0,
    );
    return {
        ...time,
        shuffleOrder: shuffleOrder ?? Prisma.DbNull,
        isMixedQueue,
    };
}

/**
 * @openapi
 * /api/playback-state:
 *   get:
 *     summary: Get current playback state for the authenticated user
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         schema:
 *           type: string
 *         description: Device identifier (defaults to "legacy")
 *     responses:
 *       200:
 *         description: Current playback state or null if none exists
 *       401:
 *         description: Not authenticated
 */
// Get current playback state for the authenticated user
router.get("/", playbackStateLimiter, requireAuth, async (req, res) => {
    try {
        const userId = req.user!.id;
        const deviceId = getPlaybackDeviceId(req);

        const playbackState = await prisma.playbackState.findUnique({
            where: { userId_deviceId: { userId, deviceId } },
        });

        if (playbackState) {
            return res.json(playbackState);
        }

        // Backward compatibility for pre-device rows
        const legacyState = await prisma.playbackState.findUnique({
            where: { userId_deviceId: { userId, deviceId: "legacy" } },
        });

        if (!legacyState) {
            return res.json(null);
        }

        // Opportunistically migrate legacy state to this device without removing legacy.
        // Multiple active devices can copy once and then diverge independently.
        if (deviceId !== "legacy") {
            return res.json(await copyLegacyState(legacyState, deviceId));
        }

        res.json(legacyState);
    } catch (error) {
        logger.error("Get playback state error:", error);
        res.status(500).json({ error: "Failed to get playback state" });
    }
});

/**
 * @openapi
 * /api/playback-state/continue:
 *   get:
 *     summary: Find a recent music queue from another device of the same account
 *     description: >-
 *       Read-only. Returns the newest consistent music queue played in the last
 *       24 hours on another device. Each entry is resolved for the caller's
 *       account. Device identifiers and stream URLs are never returned.
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         required: true
 *         schema:
 *           type: string
 *         description: Receiving device identifier. "legacy" identifiers are rejected.
 *     responses:
 *       200:
 *         description: Lookup result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [status]
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [available, stale, unsupported, none]
 *                   description: >-
 *                     stale: only older music queues exist. unsupported: the
 *                     recent queue mixes music with podcast episodes or is
 *                     inconsistent.
 *                 snapshot:
 *                   type: object
 *                   description: Present only when status is available
 *                   required: [lastPlayedAt, currentIndex, currentTime, isShuffle, shuffleOrder, items]
 *                   properties:
 *                     lastPlayedAt:
 *                       type: string
 *                       format: date-time
 *                     currentIndex:
 *                       type: integer
 *                     currentTime:
 *                       type: number
 *                       description: Start position in seconds, inside the current track
 *                     isShuffle:
 *                       type: boolean
 *                     shuffleOrder:
 *                       type: array
 *                       nullable: true
 *                       items:
 *                         type: integer
 *                     items:
 *                       type: array
 *                       items:
 *                         type: object
 *                         required: [availability, track]
 *                         properties:
 *                           availability:
 *                             type: string
 *                             enum: [available, removed, peer_offline, provider_unavailable]
 *                           track:
 *                             type: object
 *       400:
 *         description: Missing or legacy device identifier
 *       401:
 *         description: Not authenticated
 */
// Find a recent music queue from another device. Never changes stored state.
router.get("/continue", playbackStateLimiter, requireAuth, async (req, res) => {
    const deviceId = parseReceivingDeviceId(req.header("X-Playback-Device-Id"));
    if (!deviceId) {
        return sendRouteError(
            res,
            400,
            "A playback device identifier is required",
        );
    }
    try {
        res.json(await findPlaybackContinuation(req.user!.id, deviceId));
    } catch (error) {
        sendRouteFailure(
            res,
            logger,
            [
                "Continue playback lookup error:",
                "Failed to find a queue to continue",
            ],
            error,
        );
    }
});

/**
 * @openapi
 * /api/playback-state:
 *   post:
 *     summary: Update current playback state for the authenticated user
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         schema:
 *           type: string
 *         description: Device identifier (defaults to "legacy")
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - playbackType
 *             properties:
 *               playbackType:
 *                 type: string
 *                 enum: [track, audiobook, podcast]
 *               trackId:
 *                 type: string
 *               audiobookId:
 *                 type: string
 *               podcastId:
 *                 type: string
 *               queue:
 *                 type: array
 *                 description: >-
 *                   Mixed-media queue items. Entries with itemType "episode"
 *                   are podcast episodes ({itemType, id, title, podcastTitle,
 *                   podcastId, episodeId, coverUrl, duration}); all other
 *                   entries are music tracks (itemType defaults to "track"
 *                   for legacy clients).
 *                 items:
 *                   type: object
 *                   properties:
 *                     itemType:
 *                       type: string
 *                       enum: [track, episode]
 *               currentIndex:
 *                 type: integer
 *               isShuffle:
 *                 type: boolean
 *               isPlaying:
 *                 type: boolean
 *               currentTime:
 *                 type: number
 *               shuffleOrder:
 *                 type: array
 *                 description: >-
 *                   Play order as indices of the submitted queue. Stored only
 *                   when it lists every saved queue index exactly once.
 *                 items:
 *                   type: integer
 *               mixedQueue:
 *                 type: boolean
 *                 description: >-
 *                   True when the full queue mixes tracks and podcast episodes,
 *                   including entries outside the submitted part.
 *               listenTogether:
 *                 type: boolean
 *                 description: >-
 *                   True while the queue belongs to a Listen Together group.
 *                   Other devices are not offered a group queue.
 *     responses:
 *       200:
 *         description: Playback state updated
 *       400:
 *         description: Invalid playbackType or missing required fields
 *       401:
 *         description: Not authenticated
 */
// Update current playback state for the authenticated user
router.post("/", playbackStateLimiter, requireAuth, async (req, res) => {
    try {
        const userId = req.user!.id;
        const deviceId = getPlaybackDeviceId(req);
        const {
            playbackType,
            trackId,
            audiobookId,
            podcastId,
            queue,
            currentIndex,
            isShuffle,
            isPlaying,
            currentTime,
        } = req.body;

        // Validate required field
        if (!playbackType) {
            return res.status(400).json({ error: "playbackType is required" });
        }

        // Validate playback type
        const validPlaybackTypes = ["track", "audiobook", "podcast"];
        if (!validPlaybackTypes.includes(playbackType)) {
            logger.warn(
                `[PlaybackState] Invalid playbackType: ${playbackType}`,
            );
            return res.status(400).json({ error: "Invalid playbackType" });
        }

        const hasExplicitQueue = Array.isArray(queue);
        const hasExplicitCurrentIndex = Number.isInteger(currentIndex);
        const hasExplicitCurrentTime =
            typeof currentTime === "number" && Number.isFinite(currentTime);
        const hasExplicitIsShuffle = typeof isShuffle === "boolean";
        const hasExplicitIsPlaying = typeof isPlaying === "boolean";
        const safeIsPlaying = hasExplicitIsPlaying ? isPlaying : false;
        const safeCurrentTime = hasExplicitCurrentTime
            ? Math.max(0, currentTime)
            : 0;

        // `undefined` means caller omitted queue and we should preserve persisted value.
        const safeQueue = hasExplicitQueue ? sanitizeQueue(queue) : undefined;

        const safeCurrentIndexFromPayload = hasExplicitCurrentIndex
            ? Math.max(0, currentIndex)
            : 0;
        const safeCurrentIndex =
            safeQueue !== undefined
                ? Math.min(
                      safeCurrentIndexFromPayload,
                      safeQueue?.length ? safeQueue.length - 1 : 0,
                  )
                : safeCurrentIndexFromPayload;

        const updatePayload: Prisma.PlaybackStateUncheckedUpdateInput = {
            playbackType,
            trackId: trackId || null,
            audiobookId: audiobookId || null,
            podcastId: podcastId || null,
            ...(hasExplicitIsPlaying ? { isPlaying: safeIsPlaying } : {}),
        };
        if (safeQueue !== undefined) {
            updatePayload.queue =
                safeQueue === null ? Prisma.DbNull : safeQueue;
        }
        if (hasExplicitCurrentIndex || safeQueue !== undefined) {
            updatePayload.currentIndex = safeCurrentIndex;
        }
        if (hasExplicitIsShuffle) {
            updatePayload.isShuffle = isShuffle;
        }
        if (hasExplicitCurrentTime) {
            updatePayload.currentTime = safeCurrentTime;
        }

        const continuation = await buildContinuationFields(
            userId,
            deviceId,
            req.body,
            safeQueue,
        );
        Object.assign(updatePayload, continuation);

        const createPayload: Prisma.PlaybackStateUncheckedCreateInput = {
            ...continuation,
            userId,
            deviceId,
            playbackType,
            trackId: trackId || null,
            audiobookId: audiobookId || null,
            podcastId: podcastId || null,
            queue:
                safeQueue === undefined || safeQueue === null
                    ? Prisma.DbNull
                    : safeQueue,
            currentIndex:
                hasExplicitCurrentIndex || safeQueue !== undefined
                    ? safeCurrentIndex
                    : 0,
            isShuffle: hasExplicitIsShuffle ? isShuffle : false,
            isPlaying: safeIsPlaying,
            currentTime: hasExplicitCurrentTime ? safeCurrentTime : 0,
        };

        const playbackState = await upsertPlaybackStateWithAudiobookRetry({
            where: { userId_deviceId: { userId, deviceId } },
            update: updatePayload,
            create: createPayload,
        });
        publishSocialPresenceUpdate({
            userId,
            deviceId,
            reason: "playback-state",
            timestampMs: Date.now(),
        });

        res.json(playbackState);
    } catch (error: any) {
        logger.error(
            "[PlaybackState] Error saving state:",
            error?.message || error,
        );
        logger.error(
            "[PlaybackState] Full error:",
            JSON.stringify(error, Object.getOwnPropertyNames(error), 2),
        );
        if (error?.code) {
            logger.error("[PlaybackState] Error code:", error.code);
        }
        if (error?.meta) {
            logger.error("[PlaybackState] Prisma meta:", error.meta);
        }
        // Raw failure detail is available only in the server logs above.
        res.status(500).json({ error: "Failed to save playback state" });
    }
});

/**
 * @openapi
 * /api/playback-state:
 *   delete:
 *     summary: Clear playback state when the user stops playback
 *     tags: [Playback State]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: header
 *         name: X-Playback-Device-Id
 *         schema:
 *           type: string
 *         description: Device identifier (defaults to "legacy")
 *     responses:
 *       200:
 *         description: Playback state cleared
 *       401:
 *         description: Not authenticated
 */
// Clear playback state (when user stops playback completely)
router.delete("/", playbackStateLimiter, requireAuth, async (req, res) => {
    try {
        const userId = req.user!.id;
        const deviceId = getPlaybackDeviceId(req);

        // An explicit clear must also remove the shared "legacy" row;
        // otherwise the GET fallback re-migrates it onto this device and
        // the cleared queue resurrects on the next playback-state poll.
        await prisma.playbackState.deleteMany({
            where: { userId, deviceId: { in: [deviceId, "legacy"] } },
        });
        publishSocialPresenceUpdate({
            userId,
            deviceId,
            reason: "playback-state-cleared",
            timestampMs: Date.now(),
        });

        res.json({ success: true });
    } catch (error) {
        logger.error("Delete playback state error:", error);
        res.status(500).json({ error: "Failed to delete playback state" });
    }
});

export default router;
