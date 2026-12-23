import { z } from "zod";

/**
 * offlineDeviceRequest — pure request validation for the device transfer
 * routes under `/api/offline`: prepare, parts and reconcile.
 *
 * No DB, no Express: every parser takes untrusted input and returns typed
 * values or null.
 */

/** Most saved files that one reconcile request can name. */
export const MAX_RECONCILE_TRACKS = 500;

const qualitySchema = z.enum(["original", "high", "medium", "low"]);
const versionSchema = z.string().regex(/^[a-f0-9]{32}-[a-f0-9]{32}$/);
const prepareSchema = z.object({ quality: qualitySchema });
const partQuerySchema = z.object({
    quality: qualitySchema,
    version: versionSchema,
});
const reconcileSchema = z.object({
    tracks: z
        .array(
            z.object({
                trackId: z.string().min(1).max(64),
                // A version that this server never issued means "changed".
                version: z.string().min(1).max(128),
                quality: qualitySchema,
            }),
        )
        .max(MAX_RECONCILE_TRACKS),
});

/** Audio quality that a device can store. */
export type DeviceQuality = z.infer<typeof qualitySchema>;

/** One saved file as the device describes it. */
export type ReconcileTrack = z.infer<typeof reconcileSchema>["tracks"][number];

/** Returns the requested quality, or null for an invalid body. */
export function parsePrepareRequest(body: unknown): DeviceQuality | null {
    const parsed = prepareSchema.safeParse(body);
    return parsed.success ? parsed.data.quality : null;
}

/** Returns the file named by a part request, or null for an invalid query. */
export function parsePartQuery(
    query: unknown,
): z.infer<typeof partQuerySchema> | null {
    const parsed = partQuerySchema.safeParse(query);
    return parsed.success ? parsed.data : null;
}

/** Returns a part index, or null when the path does not hold one. */
export function parsePartIndex(value: string): number | null {
    return /^\d{1,7}$/.test(value) ? Number(value) : null;
}

/** Returns the saved files to compare, or null for an invalid body. */
export function parseReconcileRequest(body: unknown): ReconcileTrack[] | null {
    const parsed = reconcileSchema.safeParse(body);
    return parsed.success ? parsed.data.tracks : null;
}
