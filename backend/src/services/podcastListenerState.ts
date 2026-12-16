import type { Prisma } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { prisma } from "../utils/db";
import { isRetryableTransactionAbort } from "../utils/prismaErrors";

type EpisodeIds = { podcastId: string; episodeId: string };
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 25;

/** Optional fields preserve partial position updates. Omitted completion resets to false. */
export const episodeProgressInput = z.object({
    currentTime: z.number().nonnegative().optional(),
    duration: z.number().nonnegative().optional(),
    isFinished: z.boolean().default(false),
});
const storedProgress = episodeProgressInput.required();
type ProgressInput = z.output<typeof episodeProgressInput>;

/** Scope episode reads to both the route podcast and the authenticated listener. */
export function subscribedEpisode(
    userId: string | undefined,
    { podcastId, episodeId }: EpisodeIds,
) {
    if (!userId || !podcastId || !episodeId) return null;
    const where = {
        id: episodeId,
        podcastId,
        podcast: { subscriptions: { some: { userId } } },
    };
    return { where, userId };
}

type EpisodeAccess = NonNullable<ReturnType<typeof subscribedEpisode>>;

// Re-read the subscription after a confirmed rollback. Never replay an ambiguous commit.
async function commitListenerState<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
            return await prisma.$transaction(operation, {
                isolationLevel: "Serializable",
            });
        } catch (error) {
            if (attempt === MAX_ATTEMPTS || !isRetryableTransactionAbort(error))
                throw error;
            await delay(RETRY_DELAY_MS * attempt);
        }
    }
    throw new Error("Invalid listener transaction retry count");
}

/** Remove one subscription and its listener records together. Leave shared episode files alone. */
export function unsubscribeFromPodcast(userId: string, podcastId: string) {
    if (!userId || !podcastId) throw new Error("Missing subscription details");
    return commitListenerState(async (tx) => {
        const removed = await tx.podcastSubscription.deleteMany({
            where: { userId, podcastId },
        });
        if (removed.count === 0) return false;
        if (removed.count !== 1) throw new Error("Invalid subscription count");
        const where = { userId, episode: { podcastId } };
        await tx.podcastProgress.deleteMany({ where });
        await tx.podcastDownload.deleteMany({ where });
        return true;
    });
}

function progressResponse(row: unknown) {
    const { currentTime, duration, isFinished } = storedProgress.parse(row);
    const progress = duration > 0 ? (currentTime / duration) * 100 : 0;
    if (!Number.isFinite(progress)) throw new Error("Invalid episode progress");
    return { currentTime, progress, isFinished };
}

/** Commit a position only if the subscription check and save can both precede any removal. */
export function saveEpisodeProgress(
    { userId, where }: EpisodeAccess,
    input: ProgressInput,
) {
    const episodeId = where.id;
    return commitListenerState(async (tx) => {
        const episode = await tx.podcastEpisode.findUnique({
            where,
            select: { id: true },
        });
        if (episode?.id !== episodeId) return null;
        const row = await tx.podcastProgress.upsert({
            where: { userId_episodeId: { userId, episodeId } },
            create: { userId, episodeId, ...input },
            update: { ...input, lastPlayedAt: new Date() },
            select: { currentTime: true, duration: true, isFinished: true },
        });
        return progressResponse(row);
    });
}
