import { z } from "zod";
import { parseShuffleOrder } from "../services/playbackContinuationPolicy";
import { isPlainObject } from "../utils/plainObject";

/** Oldest playback a save can report. */
const MAX_HEARD_AGO_SECONDS = 7 * 24 * 60 * 60;

const activitySchema = z.object({
    isPlaying: z.boolean().optional().catch(undefined),
    listenTogether: z.boolean().optional().catch(undefined),
    lastHeardAgoSeconds: z.unknown().optional(),
});
const heardAgoSchema = z.number().int().min(0).max(MAX_HEARD_AGO_SECONDS);
const queueDetailsSchema = z.object({
    shuffleOrder: z.unknown().optional(),
    mixedQueue: z.boolean().optional().catch(undefined),
    queue: z.array(z.unknown()).catch([]),
});
const receivingDeviceSchema = z
    .string()
    .trim()
    .min(1)
    .transform((value) => value.substring(0, 128))
    .refine((value) => !value.startsWith("legacy"));

/**
 * Resolve when this queue was last played on the calling device, from the save
 * alone. The client reports the age of its own playback, so an idle tab cannot
 * claim another tab's. A group queue is never personal playback. Clients that
 * do not report an age count as playing while they say so.
 */
export function resolveLastPlayedAt(body: unknown, now: Date): Date | null {
    const parsed = activitySchema.safeParse(body);
    if (!parsed.success || parsed.data.listenTogether) return null;
    const { isPlaying, lastHeardAgoSeconds } = parsed.data;
    if (lastHeardAgoSeconds === undefined) return isPlaying ? now : null;
    const ago = heardAgoSchema.safeParse(lastHeardAgoSeconds);
    return ago.success ? new Date(now.getTime() - ago.data * 1000) : null;
}

const isEpisode = (item: unknown) =>
    isPlainObject(item) && item.itemType === "episode";

/**
 * Read the shuffle order and media mix submitted with a sanitized queue. The
 * mix covers the whole submission, because saving can cut off either type.
 */
export function parseSavedQueueDetails(body: unknown, queueLength: number) {
    const parsed = queueDetailsSchema.safeParse(body);
    if (!parsed.success) return { shuffleOrder: null, isMixedQueue: false };
    const { shuffleOrder, mixedQueue, queue } = parsed.data;
    return {
        shuffleOrder: parseShuffleOrder(shuffleOrder, queueLength),
        isMixedQueue:
            mixedQueue === true ||
            (queue.some(isEpisode) && !queue.every(isEpisode)),
    };
}

/** Return the receiving device id, or null when it is absent or a shared legacy id. */
export function parseReceivingDeviceId(header: unknown): string | null {
    const parsed = receivingDeviceSchema.safeParse(header);
    return parsed.success ? parsed.data : null;
}
