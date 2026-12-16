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
import { prisma } from "../utils/db";
import { enrichSimilarArtist } from "./artistEnrichment";
import { lastFmService } from "../services/lastfm";
import Redis from "ioredis";
import { createIORedisClient } from "../utils/ioredis";
import { config } from "../config";
import { enrichmentStateService } from "../services/enrichmentState";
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

/**
 * Initialize Redis connection for audio analysis queue
 */
function getRedis(): Redis {
    if (!redis) {
        redis = createIORedisClient("enrichment-queue");
    }
    return redis;
}

function isRetryableEnrichmentRedisError(error: unknown): boolean {
    const message =
        error instanceof Error ? error.message : String(error ?? "");
    return (
        message.includes("Connection is closed") ||
        message.includes("Connection is in closing state") ||
        message.includes("ECONNRESET") ||
        message.includes("ETIMEDOUT") ||
        message.includes("EPIPE")
    );
}

function recreateEnrichmentQueueRedisClient(): void {
    try {
        redis?.disconnect();
    } catch {
        // no-op
    }
    redis = createIORedisClient("enrichment-queue");
}

async function withEnrichmentQueueRedisRetry<T>(
    operationName: string,
    operation: () => Promise<T>,
): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        if (!isRetryableEnrichmentRedisError(error)) {
            throw error;
        }

        log.warn(
            `${operationName} failed due to Redis connection closure; recreating queue client and retrying once`,
            error,
        );
        recreateEnrichmentQueueRedisClient();
        return await operation();
    }
}

async function runEnrichmentCycleClaimed(
    fullMode: boolean,
    operationName: string,
): Promise<{
    artists: number;
    tracks: number;
    audioQueued: number;
}> {
    lastCycleProcessedWork = false;
    const emptyResult = { artists: 0, tracks: 0, audioQueued: 0 };
    const claim = await runWithSchedulerClaim(
        ENRICHMENT_CLAIM_KEY,
        ENRICHMENT_CLAIM_TTL_MS,
        operationName,
        async () => {
            if (isStopping && (await shouldHaltCycle())) return emptyResult;
            return runEnrichmentCycle(fullMode);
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

/**
 * Start the unified enrichment worker (incremental mode)
 */
export async function startUnifiedEnrichmentWorker() {
    log.debug("\n=== Starting Unified Enrichment Worker ===");
    log.debug(`   Artist batch: ${ARTIST_BATCH_SIZE}`);
    log.debug(`   Track batch: ${TRACK_BATCH_SIZE}`);
    log.debug(`   Interval: ${ENRICHMENT_INTERVAL_MS / 1000}s`);
    log.debug("");

    if (!config.features.audioAnalysis) {
        log.info(
            "[Features] Audio analysis disabled (AUDIO_ANALYSIS_ENABLED=false); enrichment skips audio/vibe queueing phases (steps 3-4)",
        );
    }

    // Ensure startup begins from a clean local runtime state.
    cycleControl.resume();
    isStopping = false;

    // Check if there's existing state that might be problematic
    const existingState = await enrichmentStateService.getState();

    // Only clear state if it exists and is in a non-idle state
    // This prevents clearing fresh state from a previous worker instance
    if (existingState && existingState.status !== "idle") {
        await enrichmentStateService.clear();
    }

    // Initialize state
    await enrichmentStateService.initializeState();

    // Setup control channel subscription
    await setupControlChannel();

    // Run immediately
    await runEnrichmentCycleClaimed(false, "startup enrichment cycle");
    enrichmentIdleBackoff.recordCycle(lastCycleProcessedWork, Date.now());

    enrichmentInterval = setInterval(async () => {
        if (!enrichmentIdleBackoff.isDue(Date.now())) return;
        await runEnrichmentCycleClaimed(false, "interval enrichment cycle");
        enrichmentIdleBackoff.recordCycle(lastCycleProcessedWork, Date.now());
    }, ENRICHMENT_INTERVAL_MS);
    enrichmentInterval.unref();
}

/**
 * Stop the enrichment worker
 */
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

/**
 * Executes stopUnifiedEnrichmentWorker.
 */
export async function stopUnifiedEnrichmentWorker() {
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

    if (redis) {
        redis.disconnect();
        redis = null;
    }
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
}): Promise<{
    artists: number;
    tracks: number;
    audioQueued: number;
}> {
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

    await prisma.track.updateMany({
        where: ENRICHABLE_TRACK_WHERE,
        data: {
            lastfmTags: [],
            analysisStatus: "pending",
        },
    });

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
    const result = await runEnrichmentCycleClaimed(
        true,
        "full enrichment cycle",
    );

    return result;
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
 * Used when user wants to re-fetch Last.fm mood tags without touching other enrichment
 */
export async function resetMoodTagsOnly(): Promise<{ count: number }> {
    log.debug("Resetting ONLY mood tags...");

    const result = await prisma.track.updateMany({
        where: ENRICHABLE_TRACK_WHERE,
        data: { lastfmTags: [] },
    });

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
    const artists = await runPhase("artists", executeArtistsPhase);
    if (artists === null) return false;
    run.counts.artists = artists;
    run.processed ||= artists > 0;
    const tracks = await runPhase("tracks", executeMoodTagsPhase);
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
                        lastFmService.getTrackInfo(artistName, track.title),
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

                    // Record failure
                    await enrichmentFailureService.recordFailure({
                        entityType: "track",
                        entityId: track.id,
                        entityName: `${track.album.artist.name} - ${track.title}`,
                        errorMessage: error?.message || String(error),
                        errorCode: error?.message?.includes("Timeout")
                            ? "TIMEOUT_ERROR"
                            : "LASTFM_ERROR",
                        metadata: {
                            albumId: track.albumId,
                            filePath: track.filePath,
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
            `[Track Tags] Successfully enriched ${processed}/${tracks.length} tracks`,
        );
    }

    return processed;
}

/**
 * Step 3: Queue pending tracks for audio analysis (Essentia)
 */
async function queueAudioAnalysis(): Promise<number> {
    // Find tracks that need audio analysis
    // All tracks should have filePath, so no null check needed
    const tracks = await prisma.track.findMany({
        where: {
            analysisStatus: "pending",
            removedAt: null,
            ...LOCAL_TRACK_WHERE,
        },
        select: {
            id: true,
            filePath: true,
            title: true,
            duration: true,
        },
        take: config.analysisQueues.audioMaxDepth,
        orderBy: { fileModified: "desc" },
    });

    if (tracks.length === 0) return 0;

    log.debug(
        `[Audio Analysis] Queueing ${tracks.length} tracks for Essentia...`,
    );

    let queued = 0;

    for (const track of tracks) {
        try {
            const admission = await withEnrichmentQueueRedisRetry(
                `queueAudioAnalysis.admit(${track.id})`,
                () =>
                    enqueueReservedWork(getRedis(), {
                        queueKey: "audio:analysis:queue",
                        trackId: track.id,
                        payload: JSON.stringify({
                            trackId: track.id,
                            filePath: track.filePath,
                            duration: track.duration,
                        }),
                        maxDepth: config.analysisQueues.audioMaxDepth,
                        reservationTtlSeconds:
                            config.analysisQueues.reservationTtlSeconds,
                    }),
            );
            if (admission === "full") break;
            if (admission === "queued") queued += 1;
        } catch (error) {
            log.error(`   Failed to queue ${track.title}:`, error);
        }
    }

    if (queued > 0) {
        log.debug(` Queued ${queued} tracks for audio analysis`);
    }

    return queued;
}

/**
 * Step 4: Queue tracks for provider-backed vibe embeddings.
 * Feature detection keeps this idle when no provider is available.
 */
async function queueVibeEmbeddings(): Promise<number> {
    const tracks = await withPrismaRetry(
        "queueVibeEmbeddings.track.select",
        () =>
            findLocalTracksNeedingActiveEmbedding(
                config.analysisQueues.vibeMaxDepth,
            ),
        enrichmentPrismaRetryOptions,
    );

    if (tracks.length === 0) {
        return 0;
    }

    const eligibleTracks = await withEnrichmentQueueRedisRetry(
        "queueVibeEmbeddings.retryState",
        () =>
            filterVibeRetryEligibleCandidates(tracks, (keys) =>
                getRedis().mget(...keys),
            ),
    );

    let queued = 0;

    for (const track of eligibleTracks) {
        try {
            const admission = await withEnrichmentQueueRedisRetry(
                `queueVibeEmbeddings.admit(${track.id})`,
                () =>
                    enqueueReservedWork(getRedis(), {
                        queueKey: "audio:clap:queue",
                        trackId: track.id,
                        payload: JSON.stringify({
                            trackId: track.id,
                            filePath: track.filePath,
                        }),
                        maxDepth: config.analysisQueues.vibeMaxDepth,
                        reservationTtlSeconds:
                            config.analysisQueues.reservationTtlSeconds,
                    }),
            );
            if (admission === "full") break;
            if (admission === "queued") queued += 1;
        } catch (error) {
            log.error(
                `   Failed to queue vibe embedding for ${track.id}:`,
                error,
            );
        }
    }

    return queued;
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

async function executeArtistsPhase(): Promise<number> {
    return enrichArtistsBatch();
}

async function executeMoodTagsPhase(): Promise<number> {
    return enrichTrackTagsBatch();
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

    let audioQueue = 0;
    try {
        audioQueue = await withEnrichmentQueueRedisRetry(
            "executeVibePhase.audioQueue.llen",
            () => getRedis().llen("audio:analysis:queue"),
        );
    } catch (error) {
        log.warn(
            "Unable to read audio analysis queue length; skipping vibe phase this cycle",
            error,
        );
        return 0;
    }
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

    let clapQueueLength = 0;
    try {
        clapQueueLength = await withEnrichmentQueueRedisRetry(
            "getEnrichmentProgress.clapQueueLength.llen",
            () => getRedis().llen("audio:clap:queue"),
        );
    } catch (error) {
        log.warn(
            "Failed to read CLAP queue length while computing progress; assuming 0 for this sample",
            error,
        );
    }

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
                clapPending > 0 || clapProcessing > 0 || clapQueueLength > 0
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

/**
 * Trigger an immediate enrichment cycle (non-blocking)
 * Used when new tracks are added and we want to collect mood tags right away
 * instead of waiting for the 30s background interval
 */
export async function triggerEnrichmentNow(): Promise<{
    artists: number;
    tracks: number;
    audioQueued: number;
}> {
    log.debug("Triggering immediate enrichment cycle...");
    enrichmentIdleBackoff.reset();
    enrichmentProgressMemo.invalidate();

    // Reset pause state when triggering enrichment
    cycleControl.resume();

    // Set flag to bypass isRunning check (prevents race conditions)
    immediateEnrichmentRequested = true;

    return runEnrichmentCycleClaimed(false, "immediate enrichment cycle");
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
    const cycleResult = await runEnrichmentCycleClaimed(
        false,
        "artist-only enrichment cycle",
    );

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

    const cycleResult = await runEnrichmentCycleClaimed(
        false,
        "mood-tag enrichment cycle",
    );

    return { count: result.count };
}

/**
 * Re-run audio analysis only
 * Cleans up stale jobs and queues for audio analysis
 */
export async function reRunAudioAnalysisOnly(): Promise<number> {
    log.debug("Re-running audio analysis only...");
    enrichmentProgressMemo.invalidate();

    await audioAnalysisCleanupService.cleanupStaleProcessing();

    const tracks = await prisma.track.findMany({
        where: { analysisStatus: "pending", ...ENRICHABLE_TRACK_WHERE },
        select: { id: true },
    });

    log.debug(`Found ${tracks.length} tracks pending audio analysis`);

    const queued = await queueAudioAnalysis();

    log.debug(`Queued ${queued} tracks for audio analysis`);

    return queued;
}

/**
 * Re-run vibe embeddings only
 * Cleans up stale jobs and queues for vibe embeddings
 */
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
import { toErrorMessage } from "../utils/errors";
