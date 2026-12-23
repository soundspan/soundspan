import { z } from "zod";
import type { StationRequest } from "../services/personalStation/personalStation";
import {
    STATION_BATCH_LIMIT,
    STATION_RECENT_ARTIST_LIMIT,
    STATION_RECENT_TRACK_LIMIT,
    STATION_SOURCE_VALUES,
    type StationTuning,
} from "../services/personalStation/stationTypes";

/**
 * Pure request validation for `/api/station`. Unknown fields are ignored, so a
 * newer client can call an older server during a rolling update.
 */

const MAX_ID_LENGTH = 128;
const MAX_ARTIST_NAME_LENGTH = 1_000;
/** Largest value of the integer column that stores TIDAL track ids. */
const MAX_TIDAL_ID = 2_147_483_647;

/** Parsed request values or a client-safe 400 message. */
export type StationRequestResult<T> =
    { ok: true; value: T } | { ok: false; error: string };

// PostgreSQL text cannot hold NUL, so reject it before it reaches a query.
const textSchema = z
    .string()
    .min(1)
    .refine((value) => !value.includes("\0"));
const idSchema = textSchema.max(MAX_ID_LENGTH);
const tidalIdSchema = z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .refine((value) => Number(value) <= MAX_TIDAL_ID);

const trackRefSchema = z.discriminatedUnion("source", [
    z.object({ source: z.literal("library"), id: idSchema }),
    z.object({ source: z.literal("tidal"), id: tidalIdSchema }),
    z.object({ source: z.literal("youtube"), id: idSchema }),
]);
const nextSchema = z.object({
    limit: z.number().int().min(1).max(STATION_BATCH_LIMIT),
    recentTracks: z
        .array(trackRefSchema)
        .max(STATION_RECENT_TRACK_LIMIT)
        .default([]),
    recentArtists: z
        .array(textSchema.max(MAX_ARTIST_NAME_LENGTH))
        .max(STATION_RECENT_ARTIST_LIMIT)
        .default([]),
});
const percentSchema = z.number().int().min(0).max(100);
const tuningSchema = z.object({
    familiarity: percentSchema,
    energy: percentSchema.nullable(),
    sources: z.enum(STATION_SOURCE_VALUES),
});

function parseWith<T>(
    schema: z.ZodType<T>,
    body: unknown,
): StationRequestResult<T> {
    const parsed = schema.safeParse(body);
    return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: "Invalid request body" };
}

/** Validate a refill request. */
export const parseStationRequest = (
    body: unknown,
): StationRequestResult<StationRequest> => parseWith(nextSchema, body);

/** Validate a full set of tuning values. */
export const parseStationTuning = (
    body: unknown,
): StationRequestResult<StationTuning> => parseWith(tuningSchema, body);
