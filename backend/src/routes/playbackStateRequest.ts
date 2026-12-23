import { z } from "zod";
import { parseShuffleOrder } from "../services/playbackContinuationPolicy";

/** What a save says about playback on the calling device. */
export type PlaybackActivity = "group" | "playing" | "paused" | "unknown";

const activitySchema = z.object({
    isPlaying: z.boolean().optional().catch(undefined),
    listenTogether: z.boolean().optional().catch(undefined),
});
const queueDetailsSchema = z.object({
    shuffleOrder: z.unknown().optional(),
    mixedQueue: z.boolean().optional().catch(undefined),
});
const mediaIdSchema = z.string().min(1).nullable().catch(null);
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

/** Read the shuffle order and mixed-media flag submitted with a sanitized queue. */
export function parseSavedQueueDetails(body: unknown, queueLength: number) {
    const parsed = queueDetailsSchema.safeParse(body);
    const details = parsed.success ? parsed.data : {};
    return {
        shuffleOrder: parseShuffleOrder(details.shuffleOrder, queueLength),
        isMixedQueue: details.mixedQueue ?? false,
    };
}

/** Return the id of the current track, episode or book. */
export function resolveMediaId(state: {
    trackId?: unknown;
    podcastId?: unknown;
    audiobookId?: unknown;
}): string | null {
    return mediaIdSchema.parse(
        state.trackId || state.podcastId || state.audiobookId || null,
    );
}

/** Return the receiving device id, or null when it is absent or a shared legacy id. */
export function parseReceivingDeviceId(header: unknown): string | null {
    const parsed = receivingDeviceSchema.safeParse(header);
    return parsed.success ? parsed.data : null;
}
