import { z } from "zod";
import type { StatisticsRequest } from "../services/listeningStatistics/statisticsPeriod";
import {
    createZoneCalendar,
    resolveTimezone,
} from "../services/listeningStatistics/zoneCalendar";

/**
 * playStatisticsRequest — pure query validation for
 * `GET /api/plays/statistics`. The caller passes the current time.
 */

/**
 * @openapi
 * components:
 *   schemas:
 *     StatisticsRecording:
 *       type: object
 *       required: [id, title, artistName, albumTitle, source, plays, lastPlayedAt, playback, track]
 *       properties:
 *         id: { type: string, description: "Stable track key of one played copy" }
 *         title: { type: string, nullable: true }
 *         artistName: { type: string, nullable: true }
 *         albumTitle: { type: string, nullable: true }
 *         source: { type: string, enum: [local, peer, tidal, youtube, unknown] }
 *         plays: { type: integer, description: "Plays of all copies in the period" }
 *         lastPlayedAt: { type: string, format: date-time }
 *         playback:
 *           type: object
 *           required: [isPlayable, reason, message]
 *           properties:
 *             isPlayable: { type: boolean }
 *             reason: { type: string, nullable: true, enum: [track_removed, peer_offline, provider_disconnected, recording_deleted, null] }
 *             message: { type: string, nullable: true }
 *         track:
 *           type: object
 *           nullable: true
 *           description: The copy to play, in the shape of GET /api/plays. Null when no stored copy is left.
 *     ListeningStatistics:
 *       type: object
 *       required: [period, history, totals, trend, sources, top, discoveries, coverage, dataQuality]
 *       properties:
 *         period:
 *           type: object
 *           description: Half-open span. Instants and days are null for all time.
 *           properties:
 *             kind: { type: string, enum: [30d, 90d, 365d, all, year] }
 *             year: { type: integer, nullable: true }
 *             timezone: { type: string, description: "Current IANA name of the zone" }
 *             start: { type: string, format: date-time, nullable: true }
 *             end: { type: string, format: date-time, nullable: true, description: "Exclusive" }
 *             firstDay: { type: string, format: date, nullable: true }
 *             lastDay: { type: string, format: date, nullable: true, description: "Inclusive" }
 *         history:
 *           type: object
 *           properties:
 *             firstDay: { type: string, format: date, nullable: true, description: "Local day of the user's first remaining play, whatever the period" }
 *         totals:
 *           type: object
 *           properties:
 *             plays: { type: integer }
 *             recordings: { type: integer, description: "Distinct recordings. Plays without any track identity are not counted here." }
 *             artists: { type: integer }
 *             albums: { type: integer }
 *             listeningDays: { type: integer, description: "Local days with at least one play" }
 *         trend:
 *           type: object
 *           description: One bucket per local day up to 90 days, else per local month. Buckets without plays are included.
 *           properties:
 *             unit: { type: string, enum: [day, month] }
 *             buckets:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   label: { type: string, description: "YYYY-MM-DD or YYYY-MM" }
 *                   plays: { type: integer }
 *         sources:
 *           type: object
 *           description: Plays by source. The values add up to totals.plays. Unknown counts library plays whose track was deleted; they can no longer be split into local and peer.
 *           properties:
 *             local: { type: integer }
 *             peer: { type: integer }
 *             tidal: { type: integer }
 *             youtube: { type: integer }
 *             unknown: { type: integer }
 *         top:
 *           type: object
 *           description: Up to 10 of each.
 *           properties:
 *             recordings:
 *               type: array
 *               items: { $ref: '#/components/schemas/StatisticsRecording' }
 *             artists:
 *               type: array
 *               description: Counts each play for the artist of the copy that was played
 *               items:
 *                 type: object
 *                 properties:
 *                   id: { type: string }
 *                   name: { type: string }
 *                   artistId: { type: string, nullable: true, description: "Library artist to open" }
 *                   plays: { type: integer }
 *                   lastPlayedAt: { type: string, format: date-time }
 *             albums:
 *               type: array
 *               description: Counts each play for the album of the copy that was played
 *               items:
 *                 type: object
 *                 properties:
 *                   id: { type: string }
 *                   title: { type: string }
 *                   artistName: { type: string }
 *                   albumId: { type: string, nullable: true, description: "Library album to open" }
 *                   coverArt: { type: string, nullable: true }
 *                   plays: { type: integer }
 *                   lastPlayedAt: { type: string, format: date-time }
 *         discoveries:
 *           type: object
 *           description: Recordings whose first play in the user's remaining history falls inside the period. Clearing history can change them.
 *           properties:
 *             count: { type: integer }
 *             recordings:
 *               type: array
 *               description: Up to 5, most played first
 *               items: { $ref: '#/components/schemas/StatisticsRecording' }
 *         coverage:
 *           type: object
 *           description: Visible library recordings the user has ever played, out of all visible library recordings. Both are current and ignore the period.
 *           properties:
 *             played: { type: integer }
 *             total: { type: integer }
 *         dataQuality:
 *           type: object
 *           properties:
 *             playsWithoutRecording: { type: integer, description: "Plays whose track is no longer stored" }
 *             playsNamedBySnapshot: { type: integer, description: "The part of them that the play's own title still names" }
 */
const FIRST_YEAR = 1970;
const MAX_TIMEZONE_LENGTH = 64;

export type PlayStatisticsRequestResult =
    { ok: true; value: StatisticsRequest } | { ok: false; error: string };

const timezoneSchema = z
    .string({ error: "timezone is required" })
    .max(MAX_TIMEZONE_LENGTH, { error: "Invalid timezone" })
    .transform((value, ctx) => {
        const timezone = resolveTimezone(value);
        if (timezone) return timezone;
        ctx.addIssue({ code: "custom", message: "Invalid timezone" });
        return z.NEVER;
    });

const statisticsQuerySchema = z.object({
    period: z.enum(["30d", "90d", "365d", "all", "year"], {
        error: "Invalid period. Expected one of: 30d, 90d, 365d, all, year",
    }),
    year: z
        .string({ error: "Invalid year" })
        .regex(/^\d{4}$/, { error: "Invalid year" })
        .transform(Number)
        .optional(),
    timezone: timezoneSchema,
});

function fail(error: string): PlayStatisticsRequestResult {
    return { ok: false, error };
}

/** Validates an untrusted statistics query. A year needs `period=year`. */
export function parsePlayStatisticsRequest(
    query: unknown,
    now: Date,
): PlayStatisticsRequestResult {
    const parsed = statisticsQuerySchema.safeParse(query);
    if (!parsed.success) return fail(parsed.error.issues[0].message);
    const { period, year, timezone } = parsed.data;
    if (period !== "year") {
        return year === undefined
            ? { ok: true, value: { period, timezone } }
            : fail("year requires period=year");
    }
    if (year === undefined) return fail("period=year requires year");
    const today = createZoneCalendar(timezone).dayOf(now);
    if (year < FIRST_YEAR || year > Number(today.slice(0, 4))) {
        return fail(`year must be from ${FIRST_YEAR} to the current year`);
    }
    return { ok: true, value: { period, year, timezone } };
}
