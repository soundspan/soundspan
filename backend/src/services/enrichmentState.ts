/**
 * Enrichment State Management Service
 *
 * Manages the state of enrichment processes using Redis for cross-process coordination.
 * Allows pause/resume/stop controls and tracks current progress.
 */

import { randomUUID } from "node:crypto";
import { logger } from "../utils/logger";
import type Redis from "ioredis";
import {
    REDIS_COMMAND_OPTIONS,
    redisCommandFailure,
} from "../utils/ioredisCommand";
import { discardIORedis, quitIORedis } from "../utils/ioredisShutdown";
import { createIORedisClient } from "../utils/ioredis";
import {
    commitEnrichmentChange,
    EnrichmentConflict,
    type EnrichmentChange,
    type EnrichmentCommand,
} from "./enrichmentCommit";
import {
    initialEnrichmentState,
    InvalidEnrichmentSnapshot,
    isCurrentItemPatch,
    readEnrichmentSnapshot,
    transitionEnrichment,
    updateEnrichmentSnapshot,
    type EnrichmentPatch,
    type EnrichmentState,
} from "./enrichmentSnapshot";

const ENRICHMENT_STATE_KEY = "enrichment:state";
const ENRICHMENT_CONTROL_CHANNEL = "enrichment:control";
const AUDIO_CONTROL_CHANNEL = "audio:analysis:control";
const MAX_ATTEMPTS = 3;
const log = logger.child("EnrichmentState");
type ClientKind = "redis" | "publisher";

/** Cross-process enrichment progress and control state. */
export type { EnrichmentState } from "./enrichmentSnapshot";
/** Lifecycle status shared between API and worker. */
export type EnrichmentStatus = EnrichmentState["status"];
/** Active work category, or null between phases. */
export type EnrichmentPhase = EnrichmentState["currentPhase"];

function createCommandClient(kind: ClientKind): Redis {
    return createIORedisClient(
        kind === "redis" ? "enrichment-state" : "enrichment-publisher",
        REDIS_COMMAND_OPTIONS,
    );
}

function serialize(state: EnrichmentState): string {
    // Two cycles can start during one clock tick. The internal revision is
    // stripped at the read boundary and is never part of the status response.
    return JSON.stringify({ ...state, revision: randomUUID() });
}

async function confirmChange(
    client: Redis,
    change: EnrichmentChange,
): Promise<void> {
    const observed = await client.get(change.key);
    if (observed !== change.next) throw new EnrichmentConflict();
}

class EnrichmentStateService {
    private redis = createCommandClient("redis");
    private publisher = createCommandClient("publisher");
    private closing?: Promise<void>;

    private replaceClient(kind: ClientKind, failed: Redis): void {
        if (this[kind] !== failed) return;
        discardIORedis(failed, log);
        this[kind] = createCommandClient(kind);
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
                const reason = redisCommandFailure(error);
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

    private readRawState() {
        return this.withRetry("redis", "getState", (client) =>
            client.get(ENRICHMENT_STATE_KEY),
        );
    }

    private async readSnapshot() {
        const raw = await this.readRawState();
        return { raw, state: readEnrichmentSnapshot(raw) };
    }

    /** Read the current validated state, or null if the worker cleared it. */
    async getState(): Promise<EnrichmentState | null> {
        return (await this.readSnapshot()).state;
    }

    private async commit(
        operation: string,
        change: EnrichmentChange,
    ): Promise<void> {
        const kind = change.command ? "publisher" : "redis";
        let submitted = false;
        try {
            await this.withRetry(kind, operation, (client) => {
                if (submitted) return confirmChange(client, change);
                submitted = true;
                return commitEnrichmentChange(client, change);
            });
        } catch (error) {
            if (error instanceof EnrichmentConflict) throw error;
            // Reply errors can contain the original script arguments.
            throw new Error("Could not commit enrichment state");
        }
    }

    /** Only the startup claim owner may replace a malformed snapshot. */
    async initializeState(
        startupClaim?: EnrichmentChange["startupClaim"],
    ): Promise<EnrichmentState> {
        const raw = await this.readRawState();
        let repairClaim: EnrichmentChange["startupClaim"];
        try {
            const current = readEnrichmentSnapshot(raw);
            if (
                startupClaim &&
                (current?.status === "paused" || current?.status === "stopping")
            )
                return current;
        } catch (error) {
            if (!startupClaim || !(error instanceof InvalidEnrichmentSnapshot))
                throw error;
            repairClaim = startupClaim;
        }
        const state = initialEnrichmentState(new Date().toISOString());
        await this.commit("initializeState", {
            key: ENRICHMENT_STATE_KEY,
            expected: raw,
            next: serialize(state),
            startupClaim: repairClaim,
        });
        if (repairClaim)
            log.warn("Replaced invalid enrichment state at worker startup");
        return state;
    }

    private async resolveDisplayRace(
        current: EnrichmentState,
        error: unknown,
        updates: EnrichmentPatch,
    ) {
        if (
            !(error instanceof EnrichmentConflict) ||
            !isCurrentItemPatch(updates)
        )
            throw error;
        const latest = await this.getState();
        // Parallel artists and tracks may report different names for the same
        // batch. Let the first report stand without dropping the other tasks.
        if (
            !latest ||
            latest.status !== "running" ||
            latest.status !== current.status ||
            latest.startedAt !== current.startedAt ||
            latest.currentPhase !== current.currentPhase
        )
            throw error;
        return latest;
    }

    /** Apply progress to one observed state. A missing key starts a fresh cycle. */
    async updateState(updates: EnrichmentPatch): Promise<EnrichmentState> {
        const { raw, state } = await this.readSnapshot();
        const at = new Date().toISOString();
        if (
            (updates.status === "running" || updates.status === "idle") &&
            (state?.status === "paused" || state?.status === "stopping")
        ) {
            throw new EnrichmentConflict();
        }
        const current = state ?? initialEnrichmentState(at);
        const updated = updateEnrichmentSnapshot(current, updates, at);
        try {
            await this.commit("updateState", {
                key: ENRICHMENT_STATE_KEY,
                expected: raw,
                next: serialize(updated),
            });
        } catch (error) {
            return this.resolveDisplayRace(current, error, updates);
        }
        return updated;
    }

    private async control(
        command: EnrichmentCommand,
    ): Promise<EnrichmentState> {
        const { raw, state } = await this.readSnapshot();
        const next = transitionEnrichment(
            state,
            command,
            new Date().toISOString(),
        );
        if (next === state) return next;
        await this.commit(`${command} publish`, {
            key: ENRICHMENT_STATE_KEY,
            expected: raw,
            next: serialize(next),
            command,
            channels: [ENRICHMENT_CONTROL_CHANNEL, AUDIO_CONTROL_CHANNEL],
        });
        return next;
    }

    /** Pause the current running cycle. */
    pause(): Promise<EnrichmentState> {
        return this.control("pause");
    }

    /** Resume a paused cycle or return the running state unchanged. */
    resume(): Promise<EnrichmentState> {
        return this.control("resume");
    }

    /** Request a stop after the current item finishes. */
    stop(): Promise<EnrichmentState> {
        return this.control("stop");
    }

    /** Finish an observed stop without setting a later cycle to idle. */
    async acknowledgeStop(): Promise<boolean> {
        const { raw, state } = await this.readSnapshot();
        if (!state || state.status !== "stopping") return false;
        const idle = updateEnrichmentSnapshot(
            state,
            { status: "idle", currentPhase: null },
            new Date().toISOString(),
        );
        await this.commit("acknowledgeStop", {
            key: ENRICHMENT_STATE_KEY,
            expected: raw,
            next: serialize(idle),
        });
        return true;
    }

    /** Remove only the snapshot observed by this caller. */
    async clear(): Promise<void> {
        const { raw } = await this.readSnapshot();
        if (raw === null) return;
        await this.commit("clear", {
            key: ENRICHMENT_STATE_KEY,
            expected: raw,
            next: null,
        });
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
