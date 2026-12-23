import { Router, type Response } from "express";
import type { Play } from "@prisma/client";
import { logger } from "../utils/logger";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../utils/db";
import { parseBoundedInt } from "../utils/queryParams";
import { isPostgresQueryCanceled } from "../utils/prismaErrors";
import {
    sendInternalRouteError,
    sendRouteError,
    type RouteErrorExtras,
} from "../utils/routeErrorResponse";
import { z } from "zod";
import { getListeningStatistics } from "../services/listeningStatistics";
import {
    HISTORY_TRACK_INCLUDE,
    toHistoryLibraryTrack,
    toHistoryTrackShape,
} from "../services/playHistoryTrack";
import { loadPlaybackAvailability } from "../services/playbackAvailability";
import {
    providerBlock,
    type PlaybackAvailability,
} from "../services/playbackBlock";
import {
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
import { parsePlayStatisticsRequest } from "./playStatisticsRequest";
import { isPlayOfTrack, resolvePlayTarget } from "./playTarget";

const router = Router();

router.use(requireAuth);

/** Spares the availability reads when every listed play is local. */
const LOCAL_ONLY_AVAILABILITY: PlaybackAvailability = {
    providers: { tidal: false, youtube: false },
    playablePeerIds: new Set(),
};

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
 * /api/plays/statistics:
 *   get:
 *     summary: Get private listening statistics for a period
 *     description: >-
 *       Counts the plays of the authenticated user. It never reports listening
 *       time, because plays do not store how long they were heard. Periods
 *       start and end at midnight in the given time zone. Copies of a recording
 *       count as one recording when federation or a trusted provider mapping
 *       links them, or when they share a MusicBrainz recording id or an audio
 *       hash. Rankings order by plays, then by the latest play, then by id.
 *       Artists are ranked by name, and albums by artist and title.
 *     tags: [Plays]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: period
 *         required: true
 *         schema:
 *           type: string
 *           enum: [30d, 90d, 365d, all, year]
 *         description: Rolling periods cover today and the local days before it. The current year ends with today.
 *       - in: query
 *         name: year
 *         schema:
 *           type: integer
 *           minimum: 1970
 *         description: Calendar year, up to the current one. Required with period=year and rejected with any other period.
 *       - in: query
 *         name: timezone
 *         required: true
 *         schema:
 *           type: string
 *         description: IANA time zone name, such as Europe/Paris
 *     responses:
 *       200:
 *         description: Statistics for the period
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ListeningStatistics'
 *       400:
 *         description: Invalid period, year or time zone, or an invalid combination
 *       401:
 *         description: Not authenticated
 *       503:
 *         description: The statistics took too long to compute
 */
// GET /plays/statistics
router.get("/statistics", async (req, res) => {
    const now = new Date();
    const parsed = parsePlayStatisticsRequest(req.query, now);
    if (!parsed.ok) return sendRouteError(res, 400, parsed.error);
    try {
        const userId = req.user!.id;
        res.setHeader("Cache-Control", "private, no-store");
        return res.json(
            await getListeningStatistics(userId, parsed.value, now),
        );
    } catch (error) {
        logger.error("Get listening statistics error:", error);
        if (isPostgresQueryCanceled(error)) {
            return sendRouteError(res, 503, "Statistics took too long");
        }
        return sendInternalRouteError(res, "Failed to get statistics");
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
 *         description: Invalid request body, with the code PLAY_REFUSED
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Track not found, with the code PLAY_REFUSED
 *       409:
 *         description: playId already belongs to a play of another track, with the code PLAY_REFUSED
 */
// POST /plays
router.post("/", async (req, res) => {
    const receivedAt = new Date();
    const parsed = parsePlayRequest(req.body, receivedAt);
    if (!parsed.ok) {
        return refusePlay(res, 400, "Invalid request", {
            details: parsed.issues,
        });
    }
    try {
        const userId = req.user!.id;
        const { track, identity } = parsed.value;
        const outcome = identity
            ? await recordIdentifiedPlay(userId, track, identity, receivedAt)
            : await recordAnonymousPlay(userId, track);
        if (outcome === "track_not_found") {
            return refusePlay(res, 404, "Track not found");
        }
        if (outcome === "different_track") {
            return refusePlay(
                res,
                409,
                "playId already belongs to another track",
            );
        }
        return res.json(outcome);
    } catch (error) {
        logger.error("Create play error:", error);
        res.status(500).json({ error: "Failed to log play" });
    }
});

/**
 * Refuses a play for good. A client that keeps plays drops one only on this
 * code, because a proxy can answer with the same status.
 */
function refusePlay(
    res: Response,
    status: 400 | 404 | 409,
    message: string,
    extras: RouteErrorExtras = {},
) {
    return sendRouteError(res, status, message, {
        ...extras,
        code: "PLAY_REFUSED",
    });
}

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
 *         description: playId is not a UUID, with the code PLAY_REFUSED
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: The user has no play with this id, with the code PLAY_REFUSED
 */
// POST /plays/:playId/complete
router.post("/:playId/complete", async (req, res) => {
    const playId = parsePlayId(req.params.playId);
    if (!playId) return refusePlay(res, 400, "Invalid playId");
    try {
        const play = await completePlay(req.user!.id, playId);
        if (!play) return refusePlay(res, 404, "Play not found");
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
 *         description: >-
 *           List of recent plays with track details. A peer's track carries peer
 *           with its current availability. A track that cannot be played carries
 *           playback with isPlayable false and the reason track_removed,
 *           peer_offline or provider_disconnected.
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
                track: { include: HISTORY_TRACK_INCLUDE },
                trackTidal: true,
                trackYtMusic: true,
            },
        });

        const hasRemotePlays = plays.some(
            ({ track, trackTidal, trackYtMusic }) =>
                track?.peerId || trackTidal || trackYtMusic,
        );
        const availability = hasRemotePlays
            ? await loadPlaybackAvailability(userId)
            : LOCAL_ONLY_AVAILABILITY;

        res.json(
            plays
                .map((play) => {
                    if (play.track) {
                        return {
                            id: play.id,
                            playedAt: play.playedAt,
                            source: play.source,
                            track: toHistoryLibraryTrack(
                                play.track,
                                availability.playablePeerIds,
                            ),
                        };
                    }
                    if (play.trackTidal) {
                        const normalized = normalizeTidalTrack(play.trackTidal);
                        return {
                            id: play.id,
                            playedAt: play.playedAt,
                            source: play.source,
                            track: toHistoryTrackShape(
                                normalized,
                                providerBlock("tidal", availability),
                            ),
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
                            track: toHistoryTrackShape(
                                normalized,
                                providerBlock("youtube", availability),
                            ),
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
