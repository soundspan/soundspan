import type Redis from "ioredis";
import { moodBucketService } from "../services/moodBucketService";
import { enrichmentStateService } from "../services/enrichmentState";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { redisCommandFailure } from "../utils/ioredisCommand";
import { scanRedisKeys } from "./enrichmentMixCache";

const log = logger.child("Enrichment");

type GetRedis = () => Redis | null;

interface SessionFailures {
    artists: number;
    tracks: number;
    audio: number;
}

interface Completion {
    artists: number;
    tracks: number;
    audio: number;
    hadWork: boolean;
    failures: SessionFailures;
}

/** Invalidate mixes once for each completed stage, leaving the marker unset on failure. */
export async function clearCompletedMixes(
    stage: "core" | "full",
    getRedis: GetRedis,
): Promise<void> {
    const marker = stage === "core" ? "coreCacheCleared" : "fullCacheCleared";
    const state = await enrichmentStateService.getState();
    if (state?.[marker]) return;
    try {
        const redis = getRedis();
        if (!redis) return;
        const keys = await scanRedisKeys(redis, "mixes:*");
        if (keys.length > 0) {
            await redis.del(...keys);
            log.info(
                `Cleared ${keys.length} mix cache entries after ${stage} enrichment complete`,
            );
        }
        await enrichmentStateService.updateState({ [marker]: true });
    } catch (error) {
        log.error("Failed to clear mix cache", {
            stage,
            reason: redisCommandFailure(error) ?? "unknown",
        });
    }
}

async function backfillPendingMoods(): Promise<void> {
    const state = await enrichmentStateService.getState();
    if (!state?.pendingMoodBucketBackfill || state.moodBucketBackfillInProgress)
        return;
    try {
        await enrichmentStateService.updateState({
            moodBucketBackfillInProgress: true,
        });
        log.info(
            "Running automatic mood bucket backfill after full enrichment completion...",
        );
        const { processed, assigned } =
            await moodBucketService.backfillAllTracks();
        log.info(
            `Mood bucket backfill complete: processed=${processed}, assigned=${assigned}`,
        );
        await enrichmentStateService.updateState({
            pendingMoodBucketBackfill: false,
            moodBucketBackfillInProgress: false,
        });
    } catch (error) {
        log.error(
            "Automatic mood bucket backfill failed (will retry on next fully-complete cycle):",
            error,
        );
        await enrichmentStateService.updateState({
            moodBucketBackfillInProgress: false,
        });
    }
}

function failureMessage(failures: SessionFailures): string | null {
    const { artists, tracks, audio } = failures;
    const count = artists + tracks + audio;
    if (count === 0) return null;
    const parts: string[] = [];
    if (artists > 0) parts.push(`${artists} artist(s)`);
    if (tracks > 0) parts.push(`${tracks} track(s)`);
    if (audio > 0) parts.push(`${audio} audio analysis`);
    return `${count} failures: ${parts.join(", ")}. Check Settings > Enrichment for details.`;
}

async function notifyListeners(
    summary: Completion,
    failure: string | null,
): Promise<void> {
    const { notificationService } =
        await import("../services/notificationService");
    // Use one fixed recipient snapshot and preserve per-listener delivery order.
    const users = await prisma.user.findMany({ select: { id: true } });
    const completed = `Enriched ${summary.artists} artists, ${summary.tracks} tracks, ${summary.audio} audio analyses`;
    for (const user of users) {
        if (failure) {
            await notificationService.create({
                userId: user.id,
                type: "error",
                title: "Enrichment Completed with Errors",
                message: failure,
            });
        }
        await notificationService.notifySystem(
            user.id,
            "Enrichment Complete",
            completed,
        );
    }
}

async function recordCompletion(summary: Completion): Promise<void> {
    const state = await enrichmentStateService.getState();
    if (state?.completionNotificationSent) {
        log.debug("Completion notification already sent, skipping");
        return;
    }
    const failure = failureMessage(summary.failures);
    if (!summary.hadWork && !failure) {
        await enrichmentStateService.updateState({
            completionNotificationSent: true,
        });
        log.debug(
            "Skipped completion notification (already complete at cycle start, no new work)",
        );
        return;
    }
    try {
        await notifyListeners(summary, failure);
        await enrichmentStateService.updateState({
            completionNotificationSent: true,
        });
        log.debug("Completion notification sent");
    } catch (error) {
        log.error("Failed to send completion notification:", error);
    }
}

/** Run the full-completion follow-ups only after all phases finished without a halt. */
export async function completeEnrichment(
    summary: Completion,
    getRedis: GetRedis,
): Promise<void> {
    await backfillPendingMoods();
    await clearCompletedMixes("full", getRedis);
    await recordCompletion(summary);
}
