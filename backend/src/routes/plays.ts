import { Router } from "express";
import type { Play } from "@prisma/client";
import { logger } from "../utils/logger";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../utils/db";
import { parseBoundedInt } from "../utils/queryParams";
import { sendInternalRouteError } from "../utils/routeErrorResponse";
import { z } from "zod";
import {
    type UnifiedTrackResponse,
    normalizeLocalTrack,
    normalizeTidalTrack,
    normalizeYtMusicTrack,
} from "../services/unifiedTrackResponse";
import {
    forwardScrobbleIsolated,
    forwardTrackReferenceIsolated,
} from "../services/scrobbleForwarder";
import {
    completePlay,
    findPlayByClientId,
    forwardRecordedPlay,
    recordPlay,
    recordPlayOnce,
    type IdentifiedPlay,
} from "../services/playRecorder";
import {
    parsePlayId,
    parsePlayRequest,
    type PlayIdentity,
    type PlayTrackRequest,
} from "./playRequest";
import { isPlayOfTrack, resolvePlayTarget } from "./playTarget";

const router = Router();

router.use(requireAuth);

const playHistoryRangeSchema = z.enum(["7d", "30d", "365d", "all"]);
type PlayHistoryRange = z.infer<typeof playHistoryRangeSchema>;

const getHistoryRangeStart = (
    range: Exclude<PlayHistoryRange, "all">,
): Date => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const lookbackDays = range === "7d" ? 7 : range === "30d" ? 30 : 365;
    return new Date(now - lookbackDays * dayMs);
};

/**
 * @openapi
 * /api/plays/summary:
 *   get:
 *     summary: Get play count summaries across time ranges
 *     tags: [Plays]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Play count summaries
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 allTime:
 *                   type: integer
 *                 last7Days:
 *                   type: integer
 *                 last30Days:
 *                   type: integer
 *                 last365Days:
 *                   type: integer
 *       401:
 *         description: Not authenticated
 */
// GET /plays/summary (counts for warning/confirmation UI)
router.get("/summary", async (req, res) => {
    try {
        const userId = req.user!.id;
        const now = new Date();
        const sevenDaysAgo = getHistoryRangeStart("7d");
        const thirtyDaysAgo = getHistoryRangeStart("30d");
        const yearAgo = getHistoryRangeStart("365d");

        const [allTime, last7Days, last30Days, last365Days] = await Promise.all(
            [
                prisma.play.count({
                    where: { userId },
                }),
                prisma.play.count({
                    where: {
                        userId,
                        playedAt: { gte: sevenDaysAgo, lte: now },
                    },
                }),
                prisma.play.count({
                    where: {
                        userId,
                        playedAt: { gte: thirtyDaysAgo, lte: now },
                    },
                }),
                prisma.play.count({
                    where: {
                        userId,
                        playedAt: { gte: yearAgo, lte: now },
                    },
                }),
            ],
        );

        res.json({
            allTime,
            last7Days,
            last30Days,
            last365Days,
        });
    } catch (error) {
        logger.error("Get play summary error:", error);
        res.status(500).json({ error: "Failed to get play history summary" });
    }
});

/**
 * @openapi
 * /api/plays/history:
 *   delete:
 *     summary: Clear play history for a given time range
 *     tags: [Plays]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: range
 *         schema:
 *           type: string
 *           enum: [7d, 30d, 365d, all]
 *           default: 30d
 *     responses:
 *       200:
 *         description: Play history cleared
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 range:
 *                   type: string
 *                 deletedCount:
 *                   type: integer
 *       400:
 *         description: Invalid range parameter
 *       401:
 *         description: Not authenticated
 */
// DELETE /plays/history?range=7d|30d|365d|all
router.delete("/history", async (req, res) => {
    try {
        const userId = req.user!.id;
        const parsed = playHistoryRangeSchema.safeParse(
            (req.query.range as string) || "30d",
        );

        if (!parsed.success) {
            return res.status(400).json({
                error: "Invalid range. Expected one of: 7d, 30d, 365d, all",
            });
        }

        const range = parsed.data;
        const where =
            range === "all"
                ? { userId }
                : {
                      userId,
                      playedAt: {
                          gte: getHistoryRangeStart(range),
                          lte: new Date(),
                      },
                  };

        const result = await prisma.play.deleteMany({ where });

        res.json({
            success: true,
            range,
            deletedCount: result.count,
        });
    } catch (error) {
        logger.error("Clear play history error:", error);
        res.status(500).json({ error: "Failed to clear play history" });
    }
});

/**
 * @openapi
 * /api/plays:
 *   post:
 *     summary: Log a play for a track
 *     description: >-
 *       With playId the request is idempotent. The first request logs the play
 *       and, unless playedAt or completed is set, sends a now-playing update to
 *       the user's connected services. Repeats return the same play. A finished
 *       listen is scrobbled once, by completed or by the complete endpoint.
 *       Without playId every request logs a play and scrobbles it immediately.
 *     tags: [Plays]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             properties:
 *               playId:
 *                 type: string
 *                 format: uuid
 *                 description: Client-generated id that identifies this play for the user
 *               playedAt:
 *                 type: string
 *                 format: date-time
 *                 description: When the play started. Requires playId. At most 30 days old and at most 5 minutes in the future; future times become the current time.
 *               completed:
 *                 type: boolean
 *                 description: The listen already finished. Requires playId.
 *             oneOf:
 *               - type: object
 *                 required: [trackId]
 *                 not:
 *                   anyOf:
 *                     - required: [tidalTrackId]
 *                     - required: [youtubeVideoId]
 *                 properties:
 *                   trackId:
 *                     type: string
 *                     minLength: 1
 *                     description: Local library track ID
 *               - type: object
 *                 required: [tidalTrackId, title, artist, album, duration]
 *                 not:
 *                   anyOf:
 *                     - required: [trackId]
 *                     - required: [youtubeVideoId]
 *                 properties:
 *                   tidalTrackId:
 *                     type: integer
 *                     minimum: 1
 *                   title:
 *                     type: string
 *                     minLength: 1
 *                   artist:
 *                     type: string
 *                     minLength: 1
 *                   album:
 *                     type: string
 *                     minLength: 1
 *                   duration:
 *                     type: integer
 *                     minimum: 0
 *                     description: Track duration in seconds
 *                   thumbnailUrl:
 *                     type: string
 *                     minLength: 1
 *               - type: object
 *                 required: [youtubeVideoId, title, artist, album, duration]
 *                 not:
 *                   anyOf:
 *                     - required: [trackId]
 *                     - required: [tidalTrackId]
 *                 properties:
 *                   youtubeVideoId:
 *                     type: string
 *                     minLength: 1
 *                   title:
 *                     type: string
 *                     minLength: 1
 *                   artist:
 *                     type: string
 *                     minLength: 1
 *                   album:
 *                     type: string
 *                     minLength: 1
 *                   duration:
 *                     type: integer
 *                     minimum: 0
 *                     description: Track duration in seconds
 *                   thumbnailUrl:
 *                     type: string
 *                     minLength: 1
 *     responses:
 *       200:
 *         description: The logged play, or the existing play when playId repeats
 *       400:
 *         description: Invalid request body
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Track not found
 *       409:
 *         description: playId already belongs to a play of another track
 */
// POST /plays
router.post("/", async (req, res) => {
    const receivedAt = new Date();
    const parsed = parsePlayRequest(req.body, receivedAt);
    if (!parsed.ok) {
        return res
            .status(400)
            .json({ error: "Invalid request", details: parsed.issues });
    }
    try {
        const userId = req.user!.id;
        const { track, identity } = parsed.value;
        const outcome = identity
            ? await recordIdentifiedPlay(userId, track, identity, receivedAt)
            : await recordAnonymousPlay(userId, track);
        if (outcome === "track_not_found") {
            return res.status(404).json({ error: "Track not found" });
        }
        if (outcome === "different_track") {
            return res
                .status(409)
                .json({ error: "playId already belongs to another track" });
        }
        return res.json(outcome);
    } catch (error) {
        logger.error("Create play error:", error);
        res.status(500).json({ error: "Failed to log play" });
    }
});

/** Records and scrobbles one play for a client that sends no play id. */
async function recordAnonymousPlay(
    userId: string,
    track: PlayTrackRequest,
): Promise<Play | "track_not_found"> {
    const resolved = await resolvePlayTarget(userId, track);
    if (!resolved) return "track_not_found";
    const playedAt = new Date();
    const { target } = resolved;
    const play = await recordPlay({ userId, target, playedAt });
    const event = {
        userId,
        mediaType: "music",
        kind: "scrobble",
        listenedAt: playedAt,
    } as const;
    if ("durationSeconds" in resolved) {
        const { title, artist, album } = resolved.target;
        const { durationSeconds } = resolved;
        forwardScrobbleIsolated({
            ...event,
            track: { title, artist, album, durationSeconds },
        });
    } else {
        const reference = {
            source: "local",
            id: resolved.target.trackId,
        } as const;
        forwardTrackReferenceIsolated({ ...event, reference });
    }
    return play;
}

/**
 * Records a play once per play id. Finding the play first lets a retry
 * succeed even if its track has been removed since. A play that starts now is
 * dated at the arrival of its request, because the provider lookup can outlast
 * the start of the next song.
 */
async function recordIdentifiedPlay(
    userId: string,
    track: PlayTrackRequest,
    { playId, playedAt, completed }: PlayIdentity,
    receivedAt: Date,
): Promise<Play | "track_not_found" | "different_track"> {
    let play = await findPlayByClientId(userId, playId);
    let created = false;
    if (!play) {
        const resolved = await resolvePlayTarget(userId, track);
        if (!resolved) return "track_not_found";
        ({ play, created } = await recordPlayOnce({
            userId,
            clientPlayId: playId,
            target: resolved.target,
            playedAt: playedAt ?? receivedAt,
        }));
    }
    if (!isPlayOfTrack(play, track)) return "different_track";
    if (completed) {
        play = (await completePlay(userId, playId)) ?? play;
    } else if (created && !playedAt) {
        forwardRecordedPlay(play, "now_playing");
    }
    return toPlayRow(play);
}

function toPlayRow(play: IdentifiedPlay): Play {
    const {
        track: _track,
        trackTidal: _trackTidal,
        trackYtMusic: _trackYtMusic,
        ...row
    } = play;
    return row;
}

/**
 * @openapi
 * /api/plays/{playId}/complete:
 *   post:
 *     summary: Mark a recorded play as a finished listen
 *     description: Sends one scrobble to the user's connected services, dated at the play's start. Repeated calls succeed and send nothing.
 *     tags: [Plays]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: playId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: The playId sent when the play was logged
 *     responses:
 *       200:
 *         description: The completed play
 *       400:
 *         description: playId is not a UUID
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: The user has no play with this id
 */
// POST /plays/:playId/complete
router.post("/:playId/complete", async (req, res) => {
    const playId = parsePlayId(req.params.playId);
    if (!playId) return res.status(400).json({ error: "Invalid playId" });
    try {
        const play = await completePlay(req.user!.id, playId);
        if (!play) return res.status(404).json({ error: "Play not found" });
        return res.json(toPlayRow(play));
    } catch (error) {
        logger.error("Complete play error:", error);
        return sendInternalRouteError(res, "Failed to complete play");
    }
});

/**
 * @openapi
 * /api/plays:
 *   get:
 *     summary: Get recent plays for the authenticated user
 *     tags: [Plays]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *           minimum: 1
 *           maximum: 200
 *     responses:
 *       200:
 *         description: List of recent plays with track details
 *       401:
 *         description: Not authenticated
 */
// GET /plays (recent plays for user)
router.get("/", async (req, res) => {
    try {
        const userId = req.user!.id;
        const limit = parseBoundedInt(req.query.limit, 50, 1, 200);

        const plays = await prisma.play.findMany({
            where: { userId },
            orderBy: { playedAt: "desc" },
            take: limit,
            include: {
                track: {
                    include: {
                        federationPeer: {
                            select: {
                                id: true,
                                name: true,
                                outboundStatus: true,
                            },
                        },
                        album: {
                            include: {
                                artist: {
                                    select: {
                                        id: true,
                                        name: true,
                                        mbid: true,
                                    },
                                },
                            },
                        },
                    },
                },
                trackTidal: true,
                trackYtMusic: true,
            },
        });

        res.json(
            plays
                .map((play) => {
                    if (play.track) {
                        const normalized = normalizeLocalTrack(
                            play.track as any,
                        );
                        return {
                            id: play.id,
                            playedAt: play.playedAt,
                            source: play.source,
                            track: toHistoryTrackShape(
                                normalized,
                                Boolean(play.track.removedAt),
                            ),
                        };
                    }
                    if (play.trackTidal) {
                        const normalized = normalizeTidalTrack(play.trackTidal);
                        return {
                            id: play.id,
                            playedAt: play.playedAt,
                            source: play.source,
                            track: toHistoryTrackShape(normalized),
                        };
                    }
                    if (play.trackYtMusic) {
                        const normalized = normalizeYtMusicTrack(
                            play.trackYtMusic,
                        );
                        return {
                            id: play.id,
                            playedAt: play.playedAt,
                            source: play.source,
                            track: toHistoryTrackShape(normalized),
                        };
                    }
                    return null;
                })
                .filter(
                    (entry): entry is NonNullable<typeof entry> =>
                        entry !== null,
                ),
        );
    } catch (error) {
        logger.error("Get plays error:", error);
        res.status(500).json({ error: "Failed to get plays" });
    }
});

export default router;
const toHistoryTrackShape = (
    normalized: UnifiedTrackResponse,
    isRemoved = false,
) => {
    const base = {
        id: normalized.id,
        title: normalized.title,
        displayTitle: normalized.displayTitle ?? null,
        duration: normalized.duration,
        trackNo: normalized.trackNo,
        source: normalized.source,
        provider: normalized.provider,
        filePath: normalized.filePath ?? null,
        artist: normalized.artist,
        album: {
            ...normalized.album,
            artist: normalized.artist,
        },
        ...(isRemoved
            ? {
                  playback: {
                      isPlayable: false,
                      reason: "track_removed" as const,
                      message:
                          "Playback is unavailable because this track was removed from the library.",
                  },
              }
            : {}),
    };

    if (normalized.source === "tidal") {
        return {
            ...base,
            streamSource: "tidal" as const,
            tidalTrackId: normalized.provider.tidalTrackId,
        };
    }
    if (normalized.source === "youtube") {
        return {
            ...base,
            streamSource: "youtube" as const,
            youtubeVideoId: normalized.provider.youtubeVideoId,
        };
    }
    if (normalized.source === "federated") {
        return { ...base, streamSource: "peer" as const };
    }
    return base;
};
