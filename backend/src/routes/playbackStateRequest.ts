import { z } from "zod";
import { parseShuffleOrder } from "../services/playbackContinuationPolicy";

/** What a save says about playback on the calling device. */
export type PlaybackActivity = "group" | "playing" | "paused" | "unknown";

const activitySchema = z.object({
    isPlaying: z.boolean().optional().catch(undefined),
    listenTogether: z.boolean().optional().catch(undefined),
});
const shuffleOrderSchema = z.object({ shuffleOrder: z.unknown().optional() });
const receivingDeviceSchema = z
    .string()
    .trim()
    .min(1)
    .transform((value) => value.substring(0, 128))
    .refine((value) => !value.startsWith("legacy"));

/** Classify a save. A group queue is never personal playback, even while it plays. */
export function parsePlaybackActivity(body: unknown): PlaybackActivity {
    const parsed = activitySchema.safeParse(body);
    if (!parsed.success) return "unknown";
    const { isPlaying, listenTogether } = parsed.data;
    if (listenTogether) return "group";
    if (isPlaying === undefined) return "unknown";
    return isPlaying ? "playing" : "paused";
}

/** Read a submitted shuffle order that matches the sanitized queue. */
export function parseSavedShuffleOrder(
    body: unknown,
    queueLength: number,
): number[] | null {
    const parsed = shuffleOrderSchema.safeParse(body);
    return parsed.success
        ? parseShuffleOrder(parsed.data.shuffleOrder, queueLength)
        : null;
}

/** Return the receiving device id, or null when it is absent or a shared legacy id. */
export function parseReceivingDeviceId(header: unknown): string | null {
    const parsed = receivingDeviceSchema.safeParse(header);
    return parsed.success ? parsed.data : null;
}
