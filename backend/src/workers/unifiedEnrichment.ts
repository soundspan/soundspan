/**
 * Unified Enrichment Worker
 *
 * Handles ALL enrichment in one place:
 * - Artist metadata (Last.fm, MusicBrainz)
 * - Track mood tags (Last.fm)
 * - Audio analysis (triggers Essentia via Redis queue)
 *
 * Two modes:
 * 1. FULL: Re-enriches everything regardless of status (Settings > Enrich)
 * 2. INCREMENTAL: Only new material and incomplete items (Sync)
 */

import { logger } from "../utils/logger";
import type { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { enrichSimilarArtist } from "./artistEnrichment";
import { lastFmService } from "../services/lastfm";
import { LastFmAccessError } from "../services/lastfmAccess";
import type Redis from "ioredis";
import { toErrorMessage } from "../utils/errors";
import {
    redisCommandFailure,
    REDIS_COMMAND_OPTIONS,
} from "../utils/ioredisCommand";
import { discardIORedis } from "../utils/ioredisShutdown";
import { createIORedisClient } from "../utils/ioredis";
import { config } from "../config";
import { enrichmentStateService } from "../services/enrichmentState";
import { LOOKUP_FAILED_TAG } from "../utils/moodTagMarkers";
import { EnrichmentConflict } from "../services/enrichmentCommit";
import { enrichmentFailureService } from "../services/enrichmentFailureService";
import { audioAnalysisCleanupService } from "../services/audioAnalysisCleanup";
import { rateLimiter } from "../services/rateLimiter";
import { vibeAnalysisCleanupService } from "../services/vibeAnalysisCleanup";
import { invalidateVibeAnalysis } from "../services/vibeInvalidation";
import { getSystemSettings } from "../utils/systemSettings";
import { featureDetection } from "../services/featureDetection";
import {
    clearCompletedMixes,
    completeEnrichment,
} from "./enrichmentCompletion";
import pLimit from "p-limit";
import { enqueueReservedWork } from "./enrichmentQueue";
import { filterMoodTags } from "./enrichmentMoodTags";
import { withTimeout } from "./enrichmentTimeout";
import { EnrichmentCycleControl } from "./enrichmentCycleState";
import {
    ENRICHABLE_TRACK_WHERE,
    LOCAL_TRACK_WHERE,
} from "../utils/librarySorting";
import { getActiveSpace } from "../services/embeddingSpaces";
import { findLocalTracksNeedingActiveEmbedding } from "../services/trackEmbeddings";
import { filterVibeRetryEligibleCandidates } from "../services/vibeEmbedJobs";
import {
    EnrichmentIdleBackoff,
    ExpiringMemo,
    shouldSkipEnrichmentSnapshot,
} from "./enrichmentIdlePolicy";
import { withPrismaRetry } from "../utils/prismaRetry";
import { runWithSchedulerClaim } from "../utils/schedulerClaim";

const log = logger.child("Enrichment");

// Configuration
const ARTIST_BATCH_SIZE = 10;
const TRACK_BATCH_SIZE = 20;
const ENRICHMENT_INTERVAL_MS = 5 * 1000; // 5 seconds - rate limiter handles API limits
const ENRICHMENT_IDLE_MAX_INTERVAL_MS = 5 * 60 * 1000;
const ENRICHMENT_PROGRESS_MEMO_TTL_MS = 3 * 1000;
const MAX_CONSECUTIVE_SYSTEM_FAILURES = 5; // Circuit breaker threshold
const ENRICHMENT_STOP_WAIT_INTERVAL_MS = 100;
const ENRICHMENT_STOP_MAX_WAIT_MS = 30_000;
const AUDIO_QUEUE_VIBE_HIGH_WATER_MARK = 500;
const enrichmentPrismaRetryOptions = {
    disconnectOnP2037: true,
    p2037DelayMs: 1_000,
} as const;

let isRunning = false;
let enrichmentInterval: NodeJS.Timeout | null = null;
let redis: Redis | null = null;
let queueClosed = false;
let controlSubscriber: Redis | null = null;
const cycleControl = new EnrichmentCycleControl(enrichmentStateService);
let isStopping = false;
let immediateEnrichmentRequested = false;
let consecutiveSystemFailures = 0; // Track consecutive system-level failures
let lastRunTime = 0;
let lastCycleProcessedWork = false;
const MIN_INTERVAL_MS = 10000; // Minimum 10s between cycles
const ENRICHMENT_CLAIM_KEY = "enrichment:cycle:claim";
const ENRICHMENT_CLAIM_TTL_MS = config.workers.enrichmentClaimTtlMs;
const enrichmentIdleBackoff = new EnrichmentIdleBackoff(
    ENRICHMENT_INTERVAL_MS,
    ENRICHMENT_IDLE_MAX_INTERVAL_MS,
);
const enrichmentProgressMemo = new ExpiringMemo<
    Awaited<ReturnType<typeof loadEnrichmentProgress>>
>(ENRICHMENT_PROGRESS_MEMO_TTL_MS);

// Batch failure tracking
interface BatchFailures {
    artists: { name: string; error: string }[];
    tracks: { name: string; error: string }[];
    audio: { name: string; error: string }[];
}
let currentBatchFailures: BatchFailures = {
    artists: [],
    tracks: [],
    audio: [],
};

// Session-level failure counter (accumulates across cycles, reset on enrichment start)
let sessionFailureCount = { artists: 0, tracks: 0, audio: 0 };

function getRedis(): Redis | null {
    if (queueClosed) return null;
    if (!redis) {
        redis = createIORedisClient("enrichment-queue", REDIS_COMMAND_OPTIONS);
    }
    return redis;
}

/** Retry only reads while this worker still owns the failed connection. */
async function readQueue<T>(
    failure: string,
    read: (client: Redis) => Promise<T>,
): Promise<T | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const client = getRedis();
        if (!client) return null;
        try {
            return await read(client);
        } catch (error) {
            if (queueClosed) return null;
            const reason = redisCommandFailure(error);
            const ownedFailure = reason && redis === client;
            if (ownedFailure) retireQueue(client);
            if (ownedFailure && attempt === 0) {
                log.warn("Retrying queue read", { reason });
                continue;
            }
            log.warn(failure, { reason: reason ?? "unknown" });
            break;
        }
    }
    return null;
}

function retireQueue(client: Redis) {
    if (redis !== client) return;
    redis = null;
    discardIORedis(client, log);
}

async function runEnrichmentCycleClaimed(
    trigger:
        | "startup"
        | "interval"
        | "full"
        | "immediate"
        | "artist-only"
        | "mood-tag",
): Promise<CycleResult> {
    lastCycleProcessedWork = false;
    const emptyResult = { artists: 0, tracks: 0, audioQueued: 0 };
    const claim = await runWithSchedulerClaim(
        ENRICHMENT_CLAIM_KEY,
        ENRICHMENT_CLAIM_TTL_MS,
        `${trigger} enrichment cycle`,
        async (token) => {
            if (isStopping && (await shouldHaltCycle())) return emptyResult;
            if (trigger === "startup") {
                try {
                    await enrichmentStateService.initializeState({
                        key: ENRICHMENT_CLAIM_KEY,
                        token,
                    });
                } catch (error) {
                    if (!(error instanceof EnrichmentConflict)) throw error;
                    log.debug(
                        "Skipping startup after enrichment state or claim changed",
                    );
                    return emptyResult;
                }
            }
            return runEnrichmentCycle(trigger === "full");
        },
    );
    return claim.acquired ? claim.value : emptyResult;
}

/**
 * Setup subscription to enrichment control channel
 */
async function setupControlChannel() {
    if (!controlSubscriber) {
        controlSubscriber = createIORedisClient("enrichment-control-sub");
        await controlSubscriber.subscribe("enrichment:control");

        controlSubscriber.on("message", (channel, message) => {
            if (channel === "enrichment:control") {
                log.debug(`Received control message: ${message}`);

                if (message === "pause") {
                    cycleControl.pause();
                    log.debug("Paused");
                } else if (message === "resume") {
                    cycleControl.resume();
                    log.debug("Resumed");
                } else if (message === "stop") {
                    isStopping = true;
                    cycleControl.pause();
                    log.debug(
                        "Stopping gracefully - completing current item...",
                    );
                    // DO NOT override state - let enrichmentStateService.stop() handle it
                }
            }
        });

        log.debug("Subscribed to control channel");
    }
}

/** Subscribe to controls and start the incremental worker under its cycle claim. */
export async function startUnifiedEnrichmentWorker() {
    log.debug("\n=== Starting Unified Enrichment Worker ===");
    log.debug(`   Artist batch: ${ARTIST_BATCH_SIZE}`);
    log.debug(`   Track batch: ${TRACK_BATCH_SIZE}`);
    log.debug(`   Interval: ${ENRICHMENT_INTERVAL_MS / 1000}s`);

    if (!config.features.audioAnalysis) {
        log.info(
            "[Features] Audio analysis disabled (AUDIO_ANALYSIS_ENABLED=false); enrichment skips audio/vibe queueing phases (steps 3-4)",
        );
    }

    // Only worker startup reopens the queue after shutdown.
    queueClosed = false;
    cycleControl.resume();
    isStopping = false;

    await setupControlChannel();
    await runEnrichmentCycleClaimed("startup");
    enrichmentIdleBackoff.recordCycle(lastCycleProcessedWork, Date.now());

    enrichmentInterval = setInterval(async () => {
        if (!enrichmentIdleBackoff.isDue(Date.now())) return;
        await runEnrichmentCycleClaimed("interval").catch(() => {
            log.warn("Skipping enrichment interval after cycle failure");
        });
        enrichmentIdleBackoff.recordCycle(lastCycleProcessedWork, Date.now());
    }, ENRICHMENT_INTERVAL_MS);
    enrichmentInterval.unref();
}

async function waitForActiveCycleToStop(
    maxWaitMs = ENRICHMENT_STOP_MAX_WAIT_MS,
): Promise<void> {
    const startedAt = Date.now();
    while (isRunning && Date.now() - startedAt < maxWaitMs) {
        await new Promise((resolve) =>
            setTimeout(resolve, ENRICHMENT_STOP_WAIT_INTERVAL_MS),
        );
    }

    if (isRunning) {
        log.warn(
            `Stop wait exceeded ${maxWaitMs}ms while a cycle was still running; proceeding with teardown`,
        );
    }
}

/** Stop queue admission before draining the active cycle and retiring Redis. */
export async function stopUnifiedEnrichmentWorker() {
    queueClosed = true;
    cycleControl.pause();
    isStopping = true;
    immediateEnrichmentRequested = false;

    if (enrichmentInterval) {
        clearInterval(enrichmentInterval);
        enrichmentInterval = null;
        log.debug("Worker stopped");
    }

    await waitForActiveCycleToStop();

    try {
        await cycleControl.setPhase(null);
    } catch (err) {
        log.error("Failed to update state:", err);
    } finally {
        isStopping = false;
    }

    if (redis) retireQueue(redis);
    if (controlSubscriber) {
        controlSubscriber.disconnect();
        controlSubscriber = null;
    }
}

/**
 * Run a full enrichment (re-enrich everything regardless of status)
 * Called from Settings > Enrich All
 */
export async function runFullEnrichment(options?: {
    forceVibeRebuild?: boolean;
    forceMoodBucketBackfill?: boolean;
}): Promise<CycleResult> {
    log.debug("\n=== FULL ENRICHMENT: Re-enriching everything ===\n");
    enrichmentIdleBackoff.reset();
    enrichmentProgressMemo.invalidate();

    try {
        const reconciliation =
            await enrichmentFailureService.reconcileWithLiveState();
        log.debug(
            `Reconciled ${reconciliation.resolved} of ${reconciliation.checked} enrichment failures before full run`,
        );
    } catch (error) {
        log.error(
            "Failed to reconcile enrichment failures before full run:",
            error,
        );
    }

    const forceVibeRebuild = options?.forceVibeRebuild === true;
    const forceMoodBucketBackfill = options?.forceMoodBucketBackfill === true;

    // Reset pause state when starting full enrichment
    cycleControl.resume();

    // Initialize state for new enrichment
    await enrichmentStateService.initializeState();
    await enrichmentStateService.updateState({
        pendingMoodBucketBackfill: forceMoodBucketBackfill,
        moodBucketBackfillInProgress: false,
    });

    // Reset all statuses to pending
    await prisma.artist.updateMany({
        data: { enrichmentStatus: "pending" },
    });

    const canReadTags = await lastFmService.verifyReadAccess();
    await prisma.track.updateMany({
        where: ENRICHABLE_TRACK_WHERE,
        data: {
            ...(canReadTags && { lastfmTags: [] }),
            analysisStatus: "pending",
        },
    });
    // Every song gets all its attempts again.
    if (canReadTags) await enrichmentFailureService.clearAllFailures("track");

    if (forceVibeRebuild) {
        await invalidateVibeAnalysis(
            prisma,
            ENRICHABLE_TRACK_WHERE,
            new Date(),
        );

        await enrichmentFailureService.clearAllFailures("vibe");

        log.info(
            "forceVibeRebuild enabled: preserved active vectors and reset vibe analysis state to pending",
        );
    }

    if (forceMoodBucketBackfill) {
        log.info(
            "forceMoodBucketBackfill enabled: mood bucket full backfill will run after enrichment reaches fully complete state",
        );
    }

    // Now run the enrichment cycle
    return runEnrichmentCycleClaimed("full");
}

/**
 * Reset only artist enrichment (keeps mood tags and audio analysis intact)
 * Used when user wants to re-fetch artist metadata without touching track data
 */
export async function resetArtistsOnly(): Promise<{ count: number }> {
    log.debug("Resetting ONLY artist enrichment status...");

    const result = await prisma.artist.updateMany({
        where: { enrichmentStatus: "completed" },
        data: {
            enrichmentStatus: "pending",
            lastEnriched: null,
        },
    });

    log.debug(`Reset ${result.count} artists to pending`);
    return { count: result.count };
}

/**
 * Reset only mood tags (keeps artist metadata and audio analysis intact)
 * Used when user wants to re-fetch Last.fm mood tags without touching other enrichment.
 * Throws a LastFmAccessError when Last.fm could not send the tags again.
 */
export async function resetMoodTagsOnly(): Promise<{ count: number }> {
    if (!(await lastFmService.verifyReadAccess()))
        throw new LastFmAccessError("Last.fm cannot send mood tags");
    log.debug("Resetting ONLY mood tags...");

    const result = await prisma.track.updateMany({
        where: ENRICHABLE_TRACK_WHERE,
        data: { lastfmTags: [] },
    });

    // Every song gets all its attempts again.
    await enrichmentFailureService.clearAllFailures("track");

    log.debug(`Reset mood tags for ${result.count} tracks`);
    return { count: result.count };
}

type CycleProgress = Awaited<ReturnType<typeof getEnrichmentProgress>>;
type CycleResult = { artists: number; tracks: number; audioQueued: number };
type CycleRun = { counts: CycleResult; processed: boolean };
type CycleStart = { progress: CycleProgress | null; skip: boolean };

async function admitCycle(bypass: boolean): Promise<boolean> {
    if (cycleControl.paused) return false;
    const state = await enrichmentStateService.getState();
    if (cycleControl.paused) return false;
    if (state?.status === "stopping") {
        await cycleControl.acknowledgeStop();
        return false;
    }
    if (state?.status === "paused") {
        cycleControl.pause();
        return false;
    }
    if (isRunning && !bypass) return false;
    const now = Date.now();
    if (!bypass && now - lastRunTime < MIN_INTERVAL_MS) return false;
    if (shouldSkipEnrichmentSnapshot(state, bypass)) {
        consecutiveSystemFailures = 0;
        return false;
    }
    immediateEnrichmentRequested = false;
    lastRunTime = now;
    isRunning = true;
    return true;
}

async function skipCompletedCycle(): Promise<boolean> {
    const state = await enrichmentStateService.getState();
    if (state?.status === "stopping") isStopping = true;
    if (cycleControl.paused || isStopping || state?.status === "paused")
        return true;
    if (state?.pendingMoodBucketBackfill || state?.moodBucketBackfillInProgress)
        return false;
    if (state?.status !== "idle" || state.currentPhase !== null) {
        await cycleControl.setPhase(null);
    }
    return true;
}

async function readCycleStart(bypass: boolean): Promise<CycleStart> {
    let progress: CycleProgress | null = null;
    try {
        progress = await getEnrichmentProgress();
        if (
            !bypass &&
            progress.isFullyComplete &&
            (await skipCompletedCycle())
        ) {
            return { progress, skip: true };
        }
    } catch (error) {
        log.warn(
            "Failed to read starting progress, defaulting to notification-safe mode:",
            error,
        );
    }
    return { progress, skip: false };
}

async function runAnalysisPhases(run: CycleRun): Promise<boolean> {
    if (!config.features.audioAnalysis) return true;
    const audio = await runPhase("audio", executeAudioPhase);
    if (audio === null) return false;
    run.counts.audioQueued = audio;
    run.processed ||= audio > 0;
    const vibe = await runPhase("vibe", executeVibePhase);
    if (vibe === null) return false;
    run.processed ||= vibe > 0;
    return true;
}

// Each phase can report zero items or halt the cycle. A halt must bypass all remaining phases and follow-up work.
async function runCyclePhases(run: CycleRun): Promise<boolean> {
    const artists = await runPhase("artists", enrichArtistsBatch);
    if (artists === null) return false;
    run.counts.artists = artists;
    run.processed ||= artists > 0;
    const tracks = await runPhase("tracks", enrichTrackTagsBatch);
    if (tracks === null) return false;
    run.counts.tracks = tracks;
    run.processed ||= tracks > 0;
    if (!(await runAnalysisPhases(run))) return false;
    const podcasts = await runPhase("podcasts", executePodcastRefreshPhase);
    if (podcasts === null) return false;
    run.processed ||= podcasts > 0;
    return true;
}

function logCycleProgress(progress: CycleProgress, showVibe: boolean): void {
    log.debug(`\nEnrichment Progress`);
    log.debug(
        `   Artists: ${progress.artists.completed}/${progress.artists.total} (${progress.artists.progress}%)`,
    );
    log.debug(
        `   Track Tags: ${progress.trackTags.enriched}/${progress.trackTags.total} (${progress.trackTags.progress}%)`,
    );
    log.debug(
        `   Audio Analysis: ${progress.audioAnalysis.completed}/${progress.audioAnalysis.total} (${progress.audioAnalysis.progress}%) [background]`,
    );
    if (showVibe) {
        log.debug(
            `   Vibe Embeddings: ${progress.clapEmbeddings.completed}/${progress.clapEmbeddings.total} (${progress.clapEmbeddings.progress}%) [background]`,
        );
    }
    log.debug("");
}

async function reportCycleProgress(showVibe: boolean): Promise<void> {
    enrichmentProgressMemo.invalidate();
    try {
        const progress = await getEnrichmentProgress();
        logCycleProgress(progress, showVibe);
        await enrichmentStateService.updateState({
            artists: {
                total: progress.artists.total,
                completed: progress.artists.completed,
                failed: progress.artists.failed,
            },
            tracks: {
                total: progress.trackTags.total,
                completed: progress.trackTags.enriched,
                failed: 0,
            },
            audio: {
                total: progress.audioAnalysis.total,
                completed: progress.audioAnalysis.completed,
                failed: progress.audioAnalysis.failed,
                processing: progress.audioAnalysis.processing,
            },
            completionNotificationSent: false, // Reset flag when new work is processed
        });
    } catch (error) {
        log.warn(
            "Failed to read/update enrichment progress after processing batch; continuing cycle:",
            error,
        );
    }
}

function collectBatchFailures(processed: boolean): void {
    if (processed) sessionFailureCount = { artists: 0, tracks: 0, audio: 0 };
    sessionFailureCount.artists += currentBatchFailures.artists.length;
    sessionFailureCount.tracks += currentBatchFailures.tracks.length;
    sessionFailureCount.audio += currentBatchFailures.audio.length;

    // Reset batch failures (failures are viewable in Settings > Enrichment)
    currentBatchFailures = { artists: [], tracks: [], audio: [] };
}

async function readCompletionProgress(
    start: CycleProgress | null,
    processed: boolean,
): Promise<CycleProgress | null> {
    if (!processed && start && !start.isFullyComplete)
        enrichmentProgressMemo.invalidate();
    try {
        return await getEnrichmentProgress();
    } catch (error) {
        log.warn(
            "Failed to read completion progress snapshot; skipping completion-specific post-processing for this cycle:",
            error,
        );
        return null;
    }
}

async function finishCycle(
    start: CycleProgress | null,
    processed: boolean,
): Promise<void> {
    const features = await featureDetection.getFeatures();
    if (processed) await reportCycleProgress(features.vibeEmbeddings);
    collectBatchFailures(processed);
    const progress = await readCompletionProgress(start, processed);
    if (!progress || (await shouldHaltCycle())) return;
    if (progress.coreComplete) await clearCompletedMixes("core", getRedis);
    if (await shouldHaltCycle()) return;
    if (!progress.isFullyComplete) {
        await cycleControl.repointBackgroundPhase(progress);
        return;
    }
    if (!(await cycleControl.setPhase(null))) return;
    await completeEnrichment(
        {
            hadWork: !start?.isFullyComplete || processed,
            artists: progress.artists.completed,
            tracks: progress.trackTags.enriched,
            audio: progress.audioAnalysis.completed,
            failures: { ...sessionFailureCount },
        },
        getRedis,
    );
}

async function recordCycleFailure(error: unknown): Promise<void> {
    log.error("Cycle error:", error);

    // Increment system failure counter
    consecutiveSystemFailures++;

    // Circuit breaker: Stop recording system failures after threshold
    // This prevents infinite error loops when state management fails
    if (consecutiveSystemFailures <= MAX_CONSECUTIVE_SYSTEM_FAILURES) {
        // Record system-level failure
        await enrichmentFailureService
            .recordFailure({
                entityType: "artist", // Generic type for system errors
                entityId: "system",
                entityName: "Enrichment System",
                errorMessage: toErrorMessage(error),
                errorCode: "SYSTEM_ERROR",
            })
            .catch((err) => log.error("Failed to record failure:", err));
    } else {
        log.error(
            `Circuit breaker triggered - ${consecutiveSystemFailures} consecutive system failures. ` +
                `Suppressing further error recording to prevent infinite loop.`,
        );
    }
}

/** Run one ordered cycle, preserving the counts from each completed phase on halt. */
async function runEnrichmentCycle(fullMode: boolean): Promise<CycleResult> {
    const counts = { artists: 0, tracks: 0, audioQueued: 0 };
    const bypass = fullMode || immediateEnrichmentRequested;
    if (!(await admitCycle(bypass))) return counts;
    const run = { counts, processed: false };
    try {
        if (cycleControl.paused) return counts;
        const { progress, skip } = await readCycleStart(bypass);
        if (
            !(await shouldHaltCycle()) &&
            !skip &&
            (await runCyclePhases(run))
        ) {
            await finishCycle(progress, run.processed);
        }
        consecutiveSystemFailures = 0;
    } catch (error) {
        await recordCycleFailure(error);
    } finally {
        lastCycleProcessedWork = run.processed;
        isRunning = false;
    }
    return counts;
}

/**
 * Step 1: Enrich artist metadata
 */
async function enrichArtistsBatch(): Promise<number> {
    // Get concurrency setting from system settings
    const settings = await getSystemSettings();
    const concurrency = settings?.enrichmentConcurrency || 1;

    const artists = await prisma.artist.findMany({
        where: {
            AND: [
                {
                    OR: [
                        { enrichmentStatus: "pending" },
                        { enrichmentStatus: "failed" },
                    ],
                },
                {
                    OR: [
                        { albums: { some: {} } },
                        { tracksTidal: { some: {} } },
                        { tracksYtMusic: { some: {} } },
                    ],
                },
            ],
        },
        orderBy: { name: "asc" },
        take: ARTIST_BATCH_SIZE,
    });

    if (artists.length === 0) return 0;

    log.debug(
        `[Artists] Processing ${artists.length} artists (concurrency: ${concurrency})...`,
    );

    // Use p-limit to control concurrency
    const limit = pLimit(concurrency);

    const results = await Promise.allSettled(
        artists.map((artist) =>
            limit(async () => {
                // Check if paused before processing
                if (cycleControl.paused) {
                    throw new Error("Paused");
                }

                // Update state with current artist
                await enrichmentStateService.updateState({
                    artists: {
                        current: artist.name,
                    } as any,
                });

                try {
                    // Add timeout to prevent hanging on rate-limited requests
                    // 60s to accommodate multiple sequential API calls (MusicBrainz, Wikidata, Last.fm, Fanart.tv, Deezer, covers)
                    await withTimeout(
                        enrichSimilarArtist(artist),
                        60000, // 60 second max per artist
                        `Timeout enriching artist: ${artist.name}`,
                    );
                    log.debug(`✓ ${artist.name}`);
                    return artist.name;
                } catch (error) {
                    log.error(`✗ ${artist.name}:`, error);

                    // Collect failure for batch reporting
                    currentBatchFailures.artists.push({
                        name: artist.name,
                        error: toErrorMessage(error),
                    });

                    // Record failure
                    await enrichmentFailureService.recordFailure({
                        entityType: "artist",
                        entityId: artist.id,
                        entityName: artist.name,
                        errorMessage: toErrorMessage(error),
                        errorCode:
                            error instanceof Error &&
                            error.message.includes("Timeout")
                                ? "TIMEOUT_ERROR"
                                : "ENRICHMENT_ERROR",
                        metadata: {
                            mbid: artist.mbid,
                        },
                    });
                    throw error;
                }
            }),
        ),
    );

    // Count successful enrichments
    const processed = results.filter((r) => r.status === "fulfilled").length;

    if (processed > 0) {
        log.debug(
            `[Artists] Successfully enriched ${processed}/${artists.length} artists`,
        );
    }

    return processed;
}

/** Read a song from Last.fm. A key that may not read data finds no song. */
async function loadTrackInfo(artistName: string, title: string) {
    try {
        return await lastFmService.getTrackInfo(artistName, title);
    } catch (error) {
        if (error instanceof LastFmAccessError) return null;
        throw error;
    }
}

/**
 * Record a failed tag lookup. A song that keeps failing counts as done, so that
 * it does not hold up the others.
 */
async function recordTrackTagFailure(
    track: Prisma.TrackGetPayload<{
        include: { album: { include: { artist: { select: { name: true } } } } };
    }>,
    error: any,
): Promise<void> {
    const failure = await enrichmentFailureService.recordFailure({
        entityType: "track",
        entityId: track.id,
        entityName: `${track.album.artist.name} - ${track.title}`,
        errorMessage: error?.message || String(error),
        errorCode: error?.message?.includes("Timeout")
            ? "TIMEOUT_ERROR"
            : "LASTFM_ERROR",
        metadata: { albumId: track.albumId, filePath: track.filePath },
    });
    if (!failure || failure.retryCount < failure.maxRetries) return;
    await prisma.track.update({
        where: { id: track.id },
        data: { lastfmTags: [LOOKUP_FAILED_TAG] },
    });
}

/**
 * Step 2: Enrich track mood tags from Last.fm
 * Note: No longer waits for artist enrichment - runs in parallel
 */
async function enrichTrackTagsBatch(): Promise<number> {
    // Get concurrency setting from system settings
    const settings = await getSystemSettings();
    const concurrency = settings?.enrichmentConcurrency || 1;

    // Note: Nested orderBy on relations doesn't work with isEmpty filtering in Prisma
    // Track tag enrichment doesn't depend on artist enrichment status, so we just order by recency
    // Match both empty array AND null (newly scanned tracks have null, not [])
    const tracks = await prisma.track.findMany({
        where: {
            removedAt: null,
            ...LOCAL_TRACK_WHERE,
            OR: [
                { lastfmTags: { equals: [] } },
                { lastfmTags: { isEmpty: true } },
                { lastfmTags: { equals: null } },
            ],
        },
        include: {
            album: {
                include: {
                    artist: { select: { name: true } },
                },
            },
        },
        take: TRACK_BATCH_SIZE,
        orderBy: [{ fileModified: "desc" }],
    });

    if (tracks.length === 0) return 0;

    log.debug(
        `[Track Tags] Processing ${tracks.length} tracks (concurrency: ${concurrency})...`,
    );

    // The key or its rights can have changed since this process last asked.
    // Songs looked up with outdated knowledge would count as unknown.
    await lastFmService.verifyReadAccess();

    // Use p-limit to control concurrency
    const limit = pLimit(concurrency);

    const results = await Promise.allSettled(
        tracks.map((track) =>
            limit(async () => {
                // Check if paused before processing
                if (cycleControl.paused) {
                    throw new Error("Paused");
                }

                // Update state with current track
                await enrichmentStateService.updateState({
                    tracks: {
                        current: `${track.album.artist.name} - ${track.title}`,
                    } as any,
                });

                try {
                    const artistName = track.album.artist.name;

                    // Add timeout to prevent hanging on rate-limited requests
                    const trackInfo = await withTimeout(
                        loadTrackInfo(artistName, track.title),
                        30000, // 30 second max per track
                        `Timeout enriching track: ${track.title}`,
                    );

                    if (trackInfo?.toptags?.tag) {
                        const allTags = trackInfo.toptags.tag.map(
                            (t: any) => t.name,
                        );
                        const moodTags = filterMoodTags(allTags);

                        await prisma.track.update({
                            where: { id: track.id },
                            data: {
                                lastfmTags:
                                    moodTags.length > 0
                                        ? moodTags
                                        : ["_no_mood_tags"],
                            },
                        });

                        if (moodTags.length > 0) {
                            log.debug(
                                `   ✓ ${track.title}: [${moodTags
                                    .slice(0, 3)
                                    .join(", ")}...]`,
                            );
                        }
                    } else {
                        await prisma.track.update({
                            where: { id: track.id },
                            data: { lastfmTags: ["_not_found"] },
                        });
                    }

                    // Small delay between requests
                    await new Promise((resolve) => setTimeout(resolve, 200));
                    return track.title;
                } catch (error: any) {
                    log.error(`✗ ${track.title}: ${error?.message || error}`);

                    // Collect failure for batch reporting
                    currentBatchFailures.tracks.push({
                        name: `${track.album.artist.name} - ${track.title}`,
                        error: error?.message || String(error),
                    });

                    await recordTrackTagFailure(track, error);
                    throw error;
                }
            }),
        ),
    );

    // Count successful enrichments
    const processed = results.filter((r) => r.status === "fulfilled").length;

    if (processed > 0) {
        log.debug(
            `[Track Tags] Successfully enriched ${processed}/${tracks.length} tracks`,
        );
    }

    return processed;
}

type AnalysisTrack = { id: string; filePath: string | null; duration?: number };

async function queueAnalysisTracks(
    queueKey: "audio:analysis:queue" | "audio:clap:queue",
    tracks: readonly AnalysisTrack[],
): Promise<number> {
    if (!tracks.length) return 0;
    const audio = queueKey === "audio:analysis:queue";
    const { audioMaxDepth, vibeMaxDepth, reservationTtlSeconds } =
        config.analysisQueues;
    const maxDepth = audio ? audioMaxDepth : vibeMaxDepth;
    const client = getRedis();
    if (!client) return 0;
    let queued = 0;
    for (const { id: trackId, filePath, duration } of tracks) {
        if (queueClosed || redis !== client) break;
        try {
            const admission = await enqueueReservedWork(client, {
                queueKey,
                trackId,
                maxDepth,
                reservationTtlSeconds,
                payload: JSON.stringify({
                    trackId,
                    filePath,
                    duration: audio ? duration : undefined,
                }),
            });
            if (admission === "full") break;
            if (admission === "queued") queued++;
        } catch (error) {
            const reason = redisCommandFailure(error);
            log.error("Queue admission failed", {
                queueKey,
                reason: reason ?? "unknown",
            });
            // A consumer can release the reservation before a lost reply is detected.
            if (reason) {
                retireQueue(client);
                break;
            }
        }
    }
    return queued;
}

async function queueAudioAnalysis(): Promise<number> {
    const tracks = await prisma.track.findMany({
        where: { analysisStatus: "pending", ...ENRICHABLE_TRACK_WHERE },
        select: { id: true, filePath: true, duration: true },
        take: config.analysisQueues.audioMaxDepth,
        orderBy: { fileModified: "desc" },
    });
    const queued = await queueAnalysisTracks("audio:analysis:queue", tracks);
    if (queued > 0) log.debug(`Queued ${queued} tracks for audio analysis`);
    return queued;
}

async function queueVibeEmbeddings(): Promise<number> {
    const tracks = await withPrismaRetry(
        "queueVibeEmbeddings.track.select",
        () =>
            findLocalTracksNeedingActiveEmbedding(
                config.analysisQueues.vibeMaxDepth,
            ),
        enrichmentPrismaRetryOptions,
    );
    try {
        const eligible = await filterVibeRetryEligibleCandidates(
            tracks,
            async (keys) => {
                const failure = "Unable to read vibe retry state";
                const states = await readQueue(failure, (client) =>
                    client.mget(...keys),
                );
                if (states === null) throw new Error(failure);
                return states;
            },
        );
        return queueAnalysisTracks("audio:clap:queue", eligible);
    } catch (error) {
        if (queueClosed) return 0;
        throw error;
    }
}

/**
 * Check if enrichment should stop and handle state cleanup if stopping.
 * Returns true if cycle should halt (either stopping or paused).
 */
async function shouldHaltCycle(): Promise<boolean> {
    if (isStopping) {
        await cycleControl.acknowledgeStop();
        isStopping = false;
        return true;
    }
    return cycleControl.paused;
}

/**
 * Run a phase and return result. Returns null if cycle should halt.
 */
async function runPhase(
    phaseName: "artists" | "tracks" | "audio" | "vibe" | "podcasts",
    executor: () => Promise<number>,
): Promise<number | null> {
    if (!(await cycleControl.setPhase(phaseName))) return null;
    if (await shouldHaltCycle()) return null;
    const result = await executor();
    return (await shouldHaltCycle()) ? null : result;
}

async function executeAudioPhase(): Promise<number> {
    const audioCompletedBefore = await withPrismaRetry(
        "executeAudioPhase.audioCompletedBefore.count",
        () =>
            prisma.track.count({
                where: { analysisStatus: "completed" },
            }),
        enrichmentPrismaRetryOptions,
    );

    const cleanupResult =
        await audioAnalysisCleanupService.cleanupStaleProcessing();
    if (cleanupResult.reset > 0 || cleanupResult.permanentlyFailed > 0) {
        log.debug(
            `Audio analysis cleanup: ${cleanupResult.reset} reset, ${cleanupResult.permanentlyFailed} permanently failed, ${cleanupResult.recovered} recovered`,
        );
    }

    const audioCompletedAfter = await withPrismaRetry(
        "executeAudioPhase.audioCompletedAfter.count",
        () =>
            prisma.track.count({
                where: { analysisStatus: "completed" },
            }),
        enrichmentPrismaRetryOptions,
    );
    if (audioCompletedAfter > audioCompletedBefore) {
        audioAnalysisCleanupService.recordSuccess();
    }

    if (audioAnalysisCleanupService.isCircuitOpen()) {
        log.warn("Audio analysis circuit breaker OPEN - skipping queue");
        return 0;
    }

    return queueAudioAnalysis();
}

async function executePodcastRefreshPhase(): Promise<number> {
    const podcastCount = await withPrismaRetry(
        "executePodcastRefreshPhase.podcast.count",
        () => prisma.podcast.count(),
        enrichmentPrismaRetryOptions,
    );
    if (podcastCount === 0) return 0;

    // Only refresh once per hour (check oldest lastRefreshed)
    const ONE_HOUR = 60 * 60 * 1000;
    const staleThreshold = new Date(Date.now() - ONE_HOUR);
    const stalePodcasts = await withPrismaRetry(
        "executePodcastRefreshPhase.podcast.findMany",
        () =>
            prisma.podcast.findMany({
                where: {
                    lastRefreshed: { lt: staleThreshold },
                },
                select: { id: true, title: true },
            }),
        enrichmentPrismaRetryOptions,
    );

    if (stalePodcasts.length === 0) return 0;

    log.debug(`Refreshing ${stalePodcasts.length} podcast feeds...`);

    const { refreshPodcastFeed } = await import("../routes/podcasts");
    let refreshed = 0;

    for (const podcast of stalePodcasts) {
        if (cycleControl.paused || isStopping) break;

        try {
            const result = await withTimeout(
                refreshPodcastFeed(podcast.id),
                30000,
                `Timeout refreshing podcast: ${podcast.title}`,
            );
            if (result.newEpisodesCount > 0) {
                log.debug(
                    `   [Podcast] ${podcast.title}: ${result.newEpisodesCount} new episodes`,
                );
            }
            refreshed++;
        } catch (error) {
            log.error(
                `   [Podcast] Failed to refresh ${podcast.title}:`,
                error,
            );
        }
    }

    if (refreshed > 0) {
        log.debug(`Refreshed ${refreshed} podcast feeds`);
    }

    return refreshed;
}

async function executeVibePhase(): Promise<number> {
    const features = await featureDetection.getFeatures();
    if (!features.vibeEmbeddings) {
        return 0;
    }

    const { reset } = await vibeAnalysisCleanupService.cleanupStaleProcessing();
    if (reset > 0) {
        log.debug(`Cleaned up ${reset} stale vibe processing entries`);
    }

    const audioQueue = await readQueue(
        "Unable to read audio analysis queue length, skipping vibe phase this cycle",
        (client) => client.llen("audio:analysis:queue"),
    );
    if (audioQueue === null) return 0;
    if (audioQueue > AUDIO_QUEUE_VIBE_HIGH_WATER_MARK) {
        log.debug(
            `Skipping vibe phase - audio queue high-water mark exceeded (${audioQueue} queued, limit ${AUDIO_QUEUE_VIBE_HIGH_WATER_MARK})`,
        );
        return 0;
    }

    const result = await queueVibeEmbeddings();
    if (result > 0) {
        log.debug(`Queued ${result} tracks for vibe embedding`);
    }

    return result;
}

/**
 * Get comprehensive enrichment progress
 *
 * Returns separate progress for:
 * - Artists & Track Tags: "Core" enrichment (must complete before app is fully usable)
 * - Audio Analysis: "Background" enrichment (runs in separate container, non-blocking)
 */
export async function getEnrichmentProgress() {
    return enrichmentProgressMemo.get(loadEnrichmentProgress);
}

async function loadEnrichmentProgress() {
    const [
        artistCounts,
        trackTotal,
        clapEligibleTrackCount,
        trackTagsEnriched,
        audioCompleted,
        audioPending,
        audioProcessing,
        audioFailed,
        clapEmbeddingCount,
        clapProcessing,
        clapFailedByStatus,
    ] = await withPrismaRetry(
        "getEnrichmentProgress.dbReads",
        async () => {
            // Resolved inside the retry wrapper so a transient DB failure here is
            // retried exactly like the reads it scopes.
            const activeSpace = await getActiveSpace();
            return prisma.$transaction([
                prisma.artist.groupBy({
                    by: ["enrichmentStatus"],
                    _count: true,
                }),
                prisma.track.count({ where: ENRICHABLE_TRACK_WHERE }),
                prisma.$queryRaw<{ count: bigint }[]>`
                SELECT COUNT(*) as count
                FROM "Track"
                WHERE "filePath" IS NOT NULL
                  AND origin = ${"LOCAL"}::"TrackOrigin"
                  AND "removedAt" IS NULL
            `,
                prisma.track.count({
                    where: {
                        ...ENRICHABLE_TRACK_WHERE,
                        AND: [
                            { NOT: { lastfmTags: { equals: [] } } },
                            { NOT: { lastfmTags: { equals: null } } },
                        ],
                    },
                }),
                prisma.track.count({
                    where: {
                        analysisStatus: "completed",
                        ...ENRICHABLE_TRACK_WHERE,
                    },
                }),
                prisma.track.count({
                    where: {
                        analysisStatus: "pending",
                        ...ENRICHABLE_TRACK_WHERE,
                    },
                }),
                prisma.track.count({
                    where: {
                        analysisStatus: "processing",
                        ...ENRICHABLE_TRACK_WHERE,
                    },
                }),
                prisma.track.count({
                    where: {
                        analysisStatus: "failed",
                        ...ENRICHABLE_TRACK_WHERE,
                    },
                }),
                prisma.$queryRaw<{ count: bigint }[]>`
                SELECT COUNT(*) as count
                FROM track_embeddings te
                JOIN "Track" t ON te.track_id = t.id
                WHERE te.space_id = ${activeSpace.id}
                  AND t.origin = ${"LOCAL"}::"TrackOrigin"
                  AND t."removedAt" IS NULL
            `,
                prisma.track.count({
                    where: {
                        vibeAnalysisStatus: "processing",
                        ...ENRICHABLE_TRACK_WHERE,
                    },
                }),
                prisma.track.count({
                    where: {
                        vibeAnalysisStatus: "failed",
                        ...ENRICHABLE_TRACK_WHERE,
                    },
                }),
            ]);
        },
        enrichmentPrismaRetryOptions,
    );

    const artistTotal = artistCounts.reduce((sum, s) => sum + s._count, 0);
    const artistCompleted =
        artistCounts.find((s) => s.enrichmentStatus === "completed")?._count ||
        0;
    const artistPending =
        artistCounts.find((s) => s.enrichmentStatus === "pending")?._count || 0;

    const features = await featureDetection.getFeatures();
    const clapCompleted = Number(clapEmbeddingCount[0]?.count || 0);
    const clapFailed = clapFailedByStatus;
    const clapTotal = Number(clapEligibleTrackCount[0]?.count || 0);
    const clapPending = Math.max(0, clapTotal - clapCompleted - clapFailed);
    // When AUDIO_ANALYSIS_ENABLED=false the audio/vibe phases never queue
    // work, so outstanding audio/CLAP counts can never drain and must not
    // block full completion (status idle, completion notification, caches).
    const audioRequiredForFullCompletion = config.features.audioAnalysis;
    const clapRequiredForFullCompletion =
        audioRequiredForFullCompletion && features.vibeEmbeddings;
    const clapQueueLength = clapRequiredForFullCompletion
        ? await readQueue("Unable to read CLAP queue length", (client) =>
              client.llen("audio:clap:queue"),
          )
        : 0;
    const artistProgress =
        artistTotal > 0 ? Math.round((artistCompleted / artistTotal) * 100) : 0;
    const trackTagsPending = Math.max(0, trackTotal - trackTagsEnriched);
    const trackTagsProgress =
        trackTotal > 0 ? Math.round((trackTagsEnriched / trackTotal) * 100) : 0;
    const audioProgress =
        trackTotal > 0 ? Math.round((audioCompleted / trackTotal) * 100) : 0;
    const clapProgress =
        clapTotal > 0 ? Math.round((clapCompleted / clapTotal) * 100) : 0;

    // Core enrichment is complete when artists and track tags are done
    // Audio analysis is separate - it runs in background and doesn't block
    const coreComplete = artistPending === 0 && trackTagsPending === 0;

    return {
        // Core enrichment (blocking)
        artists: {
            total: artistTotal,
            completed: artistCompleted,
            pending: artistPending,
            failed:
                artistCounts.find((s) => s.enrichmentStatus === "failed")
                    ?._count || 0,
            progress:
                artistPending > 0
                    ? Math.min(artistProgress, 99)
                    : artistProgress,
        },
        trackTags: {
            total: trackTotal,
            enriched: trackTagsEnriched,
            pending: trackTagsPending,
            progress:
                trackTagsPending > 0
                    ? Math.min(trackTagsProgress, 99)
                    : trackTagsProgress,
        },

        // Background enrichment (non-blocking, runs in audio-analyzer container)
        audioAnalysis: {
            total: trackTotal,
            completed: audioCompleted,
            pending: audioPending,
            processing: audioProcessing,
            failed: audioFailed,
            progress:
                audioPending > 0 || audioProcessing > 0
                    ? Math.min(audioProgress, 99)
                    : audioProgress,
            isBackground: true, // Flag to indicate this runs separately
        },

        // CLAP embeddings (for vibe similarity search)
        clapEmbeddings: {
            total: clapTotal,
            completed: clapCompleted,
            pending: clapPending,
            processing: clapProcessing,
            failed: clapFailed,
            progress:
                clapPending > 0 || clapProcessing > 0 || clapQueueLength !== 0
                    ? Math.min(clapProgress, 99)
                    : clapProgress,
            isBackground: true,
        },

        // Overall status
        coreComplete, // True when artists + track tags are done
        isFullyComplete:
            coreComplete &&
            (!audioRequiredForFullCompletion ||
                (audioPending === 0 && audioProcessing === 0)) &&
            (!clapRequiredForFullCompletion ||
                (clapProcessing === 0 &&
                    clapQueueLength === 0 &&
                    clapPending === 0)),
    };
}

/** Request a cycle without waiting for the background interval. */
export async function triggerEnrichmentNow(): Promise<CycleResult> {
    log.debug("Triggering immediate enrichment cycle...");
    enrichmentIdleBackoff.reset();
    enrichmentProgressMemo.invalidate();

    // Reset pause state when triggering enrichment
    cycleControl.resume();

    immediateEnrichmentRequested = true;

    return runEnrichmentCycleClaimed("immediate");
}

/**
 * Re-run artist enrichment only (from the beginning)
 * Resets artist statuses and starts sequential enrichment from Phase 1
 */
export async function reRunArtistsOnly(): Promise<{ count: number }> {
    log.debug("Re-running artist enrichment only...");
    enrichmentProgressMemo.invalidate();

    const result = await resetArtistsOnly();

    log.debug("Starting sequential enrichment from artists phase...");
    cycleControl.resume();
    immediateEnrichmentRequested = true;

    // Run full cycle but it will stop after artists phase if paused/stopped
    await runEnrichmentCycleClaimed("artist-only");

    return { count: result.count };
}

/**
 * Re-run mood tags only (from the beginning)
 * Resets mood tags and starts sequential enrichment from Phase 1
 */
export async function reRunMoodTagsOnly(): Promise<{ count: number }> {
    log.debug("Re-running mood tags only...");
    enrichmentProgressMemo.invalidate();

    const result = await resetMoodTagsOnly();

    log.debug("Starting sequential enrichment from mood tags phase...");
    cycleControl.resume();
    immediateEnrichmentRequested = true;

    await runEnrichmentCycleClaimed("mood-tag");

    return { count: result.count };
}

/** Clean up stale jobs and enqueue pending audio analysis. */
export async function reRunAudioAnalysisOnly(): Promise<number> {
    log.debug("Re-running audio analysis only...");
    enrichmentProgressMemo.invalidate();

    await audioAnalysisCleanupService.cleanupStaleProcessing();

    return queueAudioAnalysis();
}

/** Clean up stale jobs and enqueue missing embeddings. */
export async function reRunVibeEmbeddingsOnly(): Promise<number> {
    log.debug("Re-running vibe embeddings only...");
    enrichmentProgressMemo.invalidate();

    const features = await featureDetection.getFeatures();
    if (!features.vibeEmbeddings) {
        log.debug("Vibe embeddings not available, skipping");
        return 0;
    }

    await vibeAnalysisCleanupService.cleanupStaleProcessing();

    const queued = await queueVibeEmbeddings();

    log.debug(`Queued ${queued} tracks for vibe embeddings`);

    return queued;
}

export const __unifiedEnrichmentTestables = {
    withPrismaRetry,
    enrichmentPrismaRetryOptions,
    waitForActiveCycleToStop,
    runEnrichmentCycle,
    enrichArtistsBatch,
    enrichTrackTagsBatch,
    executeVibePhase,
    __setRuntimeStateForTests: (
        nextState: Partial<{
            isRunning: boolean;
            isPaused: boolean;
            isStopping: boolean;
            immediateEnrichmentRequested: boolean;
            consecutiveSystemFailures: number;
            lastRunTime: number;
            sessionFailureCount: {
                artists: number;
                tracks: number;
                audio: number;
            };
        }>,
    ) => {
        if (typeof nextState.isRunning === "boolean") {
            isRunning = nextState.isRunning;
        }
        if (typeof nextState.isPaused === "boolean") {
            if (nextState.isPaused) cycleControl.pause();
            else cycleControl.resume();
        }
        if (typeof nextState.isStopping === "boolean") {
            isStopping = nextState.isStopping;
        }
        if (typeof nextState.immediateEnrichmentRequested === "boolean") {
            immediateEnrichmentRequested =
                nextState.immediateEnrichmentRequested;
        }
        if (typeof nextState.consecutiveSystemFailures === "number") {
            consecutiveSystemFailures = nextState.consecutiveSystemFailures;
        }
        if (typeof nextState.lastRunTime === "number") {
            lastRunTime = nextState.lastRunTime;
        }
        if (nextState.sessionFailureCount) {
            sessionFailureCount = {
                artists: nextState.sessionFailureCount.artists,
                tracks: nextState.sessionFailureCount.tracks,
                audio: nextState.sessionFailureCount.audio,
            };
        }
    },
    __getRuntimeStateForTests: () => ({
        isRunning,
        isPaused: cycleControl.paused,
        isStopping,
        immediateEnrichmentRequested,
        consecutiveSystemFailures,
        lastRunTime,
        sessionFailureCount,
    }),
};
