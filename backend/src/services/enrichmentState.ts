/**
 * Enrichment State Management Service
 *
 * Manages the state of enrichment processes using Redis for cross-process coordination.
 * Allows pause/resume/stop controls and tracks current progress.
 */

import { logger } from "../utils/logger";
import type Redis from "ioredis";
import { redisConnectionFailure } from "../utils/ioredisErrors";
import { discardIORedis, quitIORedis } from "../utils/ioredisShutdown";
import { createIORedisClient } from "../utils/ioredis";

const ENRICHMENT_STATE_KEY = "enrichment:state";
const ENRICHMENT_CONTROL_CHANNEL = "enrichment:control";
const AUDIO_CONTROL_CHANNEL = "audio:analysis:control";
const MAX_ATTEMPTS = 3;
const log = logger.child("EnrichmentState");
type ClientKind = "redis" | "publisher";

/** Lifecycle status shared between API and worker. */
export type EnrichmentStatus = "idle" | "running" | "paused" | "stopping";
/** Active work category, or null between phases. */
export type EnrichmentPhase =
    "artists" | "tracks" | "audio" | "vibe" | "podcasts" | null;

/** Cross-process enrichment progress and control state. */
export interface EnrichmentState {
    status: EnrichmentStatus;
    startedAt?: string;
    pausedAt?: string;
    stoppedAt?: string;
    currentPhase: EnrichmentPhase;
    lastActivity: string;
    completionNotificationSent?: boolean; // Prevent repeated completion notifications
    coreCacheCleared?: boolean; // Prevent repeated cache clearing on core complete
    fullCacheCleared?: boolean; // Prevent repeated cache clearing on full complete
    pendingMoodBucketBackfill?: boolean; // One-shot trigger for full mood bucket backfill after full enrichment
    moodBucketBackfillInProgress?: boolean; // Guard to prevent duplicate backfill runs
    stoppingInfo?: {
        phase: string;
        currentItem: string;
        itemsRemaining: number;
    };

    // Progress tracking
    artists: {
        total: number;
        completed: number;
        failed: number;
        current?: string; // Currently processing artist name
    };
    tracks: {
        total: number;
        completed: number;
        failed: number;
        current?: string; // Currently processing track
    };
    audio: {
        total: number;
        completed: number;
        failed: number;
        processing: number; // Currently in worker pool
    };
}

class EnrichmentStateService {
    private redis: Redis;
    private publisher: Redis;

    constructor() {
        this.redis = createIORedisClient("enrichment-state");
        this.publisher = createIORedisClient("enrichment-publisher");
    }

    private closing?: Promise<void>;

    private replaceClient(kind: ClientKind, failed: Redis): void {
        if (this[kind] !== failed) return;
        discardIORedis(failed, log);
        this[kind] = createIORedisClient(
            kind === "redis" ? "enrichment-state" : "enrichment-publisher",
        );
    }

    private async withRetry<T>(
        kind: ClientKind,
        operationName: string,
        operation: (client: Redis) => Promise<T>,
    ): Promise<T> {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            if (this.closing) throw new Error("Enrichment Redis is closing");
            const client = this[kind];
            try {
                return await operation(client);
            } catch (error) {
                const reason = redisConnectionFailure(error);
                if (!reason || attempt === MAX_ATTEMPTS || this.closing)
                    throw error;
                log.warn(
                    `${operationName} failed due to Redis connection closure`,
                    { reason, attempt },
                );
                this.replaceClient(kind, client);
                await new Promise((resolve) =>
                    setTimeout(resolve, 250 * attempt),
                );
            }
        }
        throw new Error("Enrichment Redis retry limit exhausted");
    }

    /**
     * Get current enrichment state
     */
    async getState(): Promise<EnrichmentState | null> {
        const data = await this.withRetry("redis", "getState", (client) =>
            client.get(ENRICHMENT_STATE_KEY),
        );
        if (!data) {
            return null;
        }
        return JSON.parse(data);
    }

    /**
     * Initialize enrichment state
     */
    async initializeState(): Promise<EnrichmentState> {
        const state: EnrichmentState = {
            status: "running",
            startedAt: new Date().toISOString(),
            currentPhase: "artists",
            lastActivity: new Date().toISOString(),
            completionNotificationSent: false, // Reset notification flag on new enrichment
            coreCacheCleared: false, // Reset cache flag on new enrichment
            fullCacheCleared: false, // Reset cache flag on new enrichment
            pendingMoodBucketBackfill: false,
            moodBucketBackfillInProgress: false,
            artists: { total: 0, completed: 0, failed: 0 },
            tracks: { total: 0, completed: 0, failed: 0 },
            audio: { total: 0, completed: 0, failed: 0, processing: 0 },
        };

        await this.setState(state);
        return state;
    }

    /**
     * Update enrichment state
     */
    async setState(state: EnrichmentState): Promise<void> {
        state.lastActivity = new Date().toISOString();
        await this.withRetry("redis", "setState", (client) =>
            client.set(ENRICHMENT_STATE_KEY, JSON.stringify(state)),
        );
    }

    /**
     * Update specific fields in state
     * Auto-initializes state if it doesn't exist
     */
    async updateState(
        updates: Partial<EnrichmentState>,
    ): Promise<EnrichmentState> {
        let current = await this.getState();

        // Auto-initialize if state doesn't exist
        if (!current) {
            log.debug("State not found, initializing...");
            current = await this.initializeState();
        }

        const updated = { ...current, ...updates };
        await this.setState(updated);
        return updated;
    }

    /**
     * Pause enrichment process
     */
    async pause(): Promise<EnrichmentState> {
        const state = await this.getState();
        if (!state) {
            throw new Error("No active enrichment to pause");
        }

        if (state.status !== "running") {
            throw new Error(`Cannot pause enrichment in ${state.status} state`);
        }

        const updated = await this.updateState({
            status: "paused",
            pausedAt: new Date().toISOString(),
        });

        // Notify workers via pub/sub
        await this.withRetry("publisher", "pause publish", (client) =>
            client.publish(ENRICHMENT_CONTROL_CHANNEL, "pause"),
        );
        await this.withRetry("publisher", "pause audio publish", (client) =>
            client.publish(AUDIO_CONTROL_CHANNEL, "pause"),
        );

        log.debug("Paused");
        return updated;
    }

    /**
     * Resume enrichment process
     */
    async resume(): Promise<EnrichmentState> {
        const state = await this.getState();
        if (!state) {
            throw new Error("No enrichment state to resume");
        }

        // Idempotent: If already running, return success
        if (state.status === "running") {
            log.debug("Already running");
            return state;
        }

        if (state.status !== "paused") {
            throw new Error(
                `Cannot resume enrichment in ${state.status} state`,
            );
        }

        const updated = await this.updateState({
            status: "running",
            pausedAt: undefined,
        });

        // Notify workers via pub/sub
        await this.withRetry("publisher", "resume publish", (client) =>
            client.publish(ENRICHMENT_CONTROL_CHANNEL, "resume"),
        );
        await this.withRetry("publisher", "resume audio publish", (client) =>
            client.publish(AUDIO_CONTROL_CHANNEL, "resume"),
        );

        log.debug("Resumed");
        return updated;
    }

    /**
     * Stop enrichment process
     */
    async stop(): Promise<EnrichmentState> {
        const state = await this.getState();
        if (!state) {
            throw new Error("No active enrichment to stop");
        }

        // Idempotent: If already idle, return success
        if (state.status === "idle") {
            log.debug("Already stopped (idle)");
            return state;
        }

        const updated = await this.updateState({
            status: "stopping",
            stoppedAt: new Date().toISOString(),
        });

        // Notify workers via pub/sub
        await this.withRetry("publisher", "stop publish", (client) =>
            client.publish(ENRICHMENT_CONTROL_CHANNEL, "stop"),
        );
        await this.withRetry("publisher", "stop audio publish", (client) =>
            client.publish(AUDIO_CONTROL_CHANNEL, "stop"),
        );

        log.debug(
            "Stopping (worker will transition to idle when current item completes)...",
        );

        return updated;
    }

    /**
     * Clear enrichment state (set to idle)
     */
    async clear(): Promise<void> {
        await this.withRetry("redis", "clear", (client) =>
            client.del(ENRICHMENT_STATE_KEY),
        );
        log.debug("Cleared");
    }

    /**
     * Check if enrichment is currently running
     */
    async isRunning(): Promise<boolean> {
        const state = await this.getState();
        return state?.status === "running";
    }

    /**
     * Check if enrichment is paused
     */
    async isPaused(): Promise<boolean> {
        const state = await this.getState();
        return state?.status === "paused";
    }

    /**
     * Check for hung processes (no activity for > 15 minutes)
     */
    async detectHang(): Promise<boolean> {
        const state = await this.getState();
        if (!state || state.status !== "running") {
            return false;
        }

        const lastActivity = new Date(state.lastActivity);
        const now = new Date();
        const minutesSinceActivity =
            (now.getTime() - lastActivity.getTime()) / (1000 * 60);

        return minutesSinceActivity > 15;
    }

    private async closeClients(): Promise<void> {
        const results = await Promise.allSettled([
            quitIORedis(this.redis, log),
            quitIORedis(this.publisher, log),
        ]);
        if (results.some((result) => result.status === "rejected")) {
            throw new Error("Enrichment Redis shutdown failed");
        }
    }

    /** Retire both connections once. Late failed operations cannot recreate them. */
    disconnect(): Promise<void> {
        return (this.closing ??= this.closeClients());
    }
}

/** Worker and API access to the shared enrichment state and control channels. */
export const enrichmentStateService = new EnrichmentStateService();
