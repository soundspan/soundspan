import type { Prisma } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { prisma } from "../utils/db";
import { isRetryableTransactionAbort } from "../utils/prismaErrors";
import {
    isRetryablePrismaError,
    reconnectForRetry,
} from "../utils/prismaRetry";
import {
    decideBookmarkDelete,
    decideBookmarkSave,
    decideSubmittedListen,
    type EpisodeProgressChange,
    type EpisodeProgressState,
} from "./podcastBookmarkPolicy";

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

/** Scope an episode read to the listener when the request names no podcast. */
export function listenerEpisode(userId: string, episodeId: string) {
    const where = {
        id: episodeId,
        podcast: { subscriptions: { some: { userId } } },
    };
    return { where, userId };
}

type EpisodeAccess = ReturnType<typeof listenerEpisode>;

/** A download transaction failed before commit or was explicitly rolled back. */
export class DownloadSaveAborted extends Error {}

// A rejected callback cannot request a commit. A returned callback needs proof of rollback.
async function commitListenerState<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
    policy: "aborts" | "download" = "aborts",
): Promise<T> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        let commitRequested = false;
        try {
            return await prisma.$transaction(
                async (tx) => {
                    const value = await operation(tx);
                    commitRequested = true;
                    return value;
                },
                { isolationLevel: "Serializable" },
            );
        } catch (error) {
            const rolledBack = isRetryableTransactionAbort(error);
            const beforeCommit = policy === "download" && !commitRequested;
            const reconnect =
                beforeCommit &&
                !rolledBack &&
                isRetryablePrismaError(error, "engine-only");
            if (attempt === MAX_ATTEMPTS || (!rolledBack && !reconnect)) {
                if (beforeCommit || (policy === "download" && rolledBack))
                    throw new DownloadSaveAborted();
                throw error;
            }
            if (reconnect) await reconnectForRetry(error);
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

async function hasAccess(
    tx: Prisma.TransactionClient,
    { where }: EpisodeAccess,
) {
    const episode = await tx.podcastEpisode.findUnique({
        where,
        select: { id: true },
    });
    return episode?.id === where.id;
}

/** Publish a validated local file only for a current subscription. Keep disk I/O outside the transaction. */
export function saveEpisodeDownload(
    access: EpisodeAccess,
    file: { localPath: string; fileSizeMb: number },
) {
    const {
        userId,
        where: { id: episodeId },
    } = access;
    const now = new Date();
    const data = { ...file, downloadedAt: now, lastAccessedAt: now };
    return commitListenerState(async (tx) => {
        if (!(await hasAccess(tx, access))) return false;
        await tx.podcastDownload.upsert({
            where: { userId_episodeId: { userId, episodeId } },
            create: { userId, episodeId, ...data },
            update: data,
            select: { id: true },
        });
        return true;
    }, "download");
}

/** Commit a position only if the subscription check and save can both precede any removal. */
export function saveEpisodeProgress(
    access: EpisodeAccess,
    input: ProgressInput,
) {
    const {
        userId,
        where: { id: episodeId },
    } = access;
    return commitListenerState(async (tx) => {
        if (!(await hasAccess(tx, access))) return null;
        const row = await tx.podcastProgress.upsert({
            where: { userId_episodeId: { userId, episodeId } },
            create: { userId, episodeId, ...input },
            update: { ...input, lastPlayedAt: new Date() },
            select: { currentTime: true, duration: true, isFinished: true },
        });
        return progressResponse(row);
    });
}

async function readProgressState(
    tx: Prisma.TransactionClient,
    { userId, where }: EpisodeAccess,
): Promise<EpisodeProgressState | null> {
    const episode = await tx.podcastEpisode.findUnique({
        where,
        select: {
            duration: true,
            progress: {
                where: { userId },
                select: {
                    currentTime: true,
                    duration: true,
                    isFinished: true,
                    lastPlayedAt: true,
                },
            },
        },
    });
    if (!episode) return null;
    return {
        stored: episode.progress[0] ?? null,
        feedDuration: episode.duration,
        now: new Date(),
    };
}

async function applyProgressChange(
    tx: Prisma.TransactionClient,
    { userId, where: { id: episodeId } }: EpisodeAccess,
    change: EpisodeProgressChange,
    now: Date,
) {
    if (change.kind === "none") return;
    if (change.kind === "clear") {
        await tx.podcastProgress.deleteMany({ where: { userId, episodeId } });
        return;
    }
    const { currentTime, duration, isFinished } = change;
    const data = { currentTime, duration, isFinished, lastPlayedAt: now };
    await tx.podcastProgress.upsert({
        where: { userId_episodeId: { userId, episodeId } },
        create: { userId, episodeId, ...data },
        update: data,
        select: { id: true },
    });
}

/** Read, decide and write in one transaction. A retry repeats all three. False means no access. */
function changeEpisodeProgress(
    access: EpisodeAccess,
    decide: (state: EpisodeProgressState) => EpisodeProgressChange,
): Promise<boolean> {
    return commitListenerState(async (tx) => {
        const state = await readProgressState(tx, access);
        if (!state) return false;
        await applyProgressChange(tx, access, decide(state), state.now);
        return true;
    });
}

/** Apply a client bookmark to the listener's episode progress. */
export function saveEpisodeBookmark(access: EpisodeAccess, position: number) {
    return changeEpisodeProgress(access, (state) =>
        decideBookmarkSave(state, position),
    );
}

/** Finish the episode or clear its position after a client removes the bookmark. */
export function deleteEpisodeBookmark(access: EpisodeAccess) {
    return changeEpisodeProgress(access, decideBookmarkDelete);
}

/** Finish the episode when a submitted listen confirms a position near its end. */
export function recordEpisodeListen(access: EpisodeAccess) {
    return changeEpisodeProgress(access, decideSubmittedListen);
}
