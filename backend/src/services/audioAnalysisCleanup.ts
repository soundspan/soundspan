import { prisma } from "../utils/db";
import {
    LOCAL_TRACK_WHERE,
    ENRICHABLE_TRACK_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { enrichmentFailureService } from "./enrichmentFailureService";

const log = logger.child("AudioAnalysisCleanup");
const CLEANUP_PAGE_SIZE = 100;

const STALE_THRESHOLD_MINUTES = 15;
const MAX_RETRIES = 3;
const CIRCUIT_BREAKER_THRESHOLD = 30;
const CIRCUIT_BREAKER_WINDOW_MS = 5 * 60 * 1000;

type CircuitState = "closed" | "open" | "half-open";

function loadStaleClaims(cutoff: Date) {
    return prisma.track.findMany({
        where: {
            ...ENRICHABLE_TRACK_WHERE,
            analysisStatus: "processing",
            OR: [
                { analysisStartedAt: { lt: cutoff } },
                { analysisStartedAt: null, updatedAt: { lt: cutoff } },
            ],
        },
        orderBy: [{ analysisStartedAt: "asc" }, { id: "asc" }],
        take: CLEANUP_PAGE_SIZE,
        select: {
            id: true,
            title: true,
            filePath: true,
            updatedAt: true,
            analysisRetryCount: true,
            analysisStartedAt: true,
            album: { select: { artist: { select: { name: true } } } },
        },
    });
}

type StaleClaim = Awaited<ReturnType<typeof loadStaleClaims>>[number];

async function releaseClaim(track: StaleClaim) {
    const retryCount = track.analysisRetryCount + 1;
    const where = {
        ...ENRICHABLE_TRACK_WHERE,
        id: track.id,
        analysisStatus: "processing",
        analysisStartedAt: track.analysisStartedAt,
        analysisRetryCount: track.analysisRetryCount,
        updatedAt: track.updatedAt,
    };
    const data = { analysisStartedAt: null, analysisRetryCount: retryCount };
    if (retryCount < MAX_RETRIES) {
        const reset = await prisma.track.updateMany({
            where,
            data: {
                ...data,
                analysisStatus: "pending",
                analysisError: `Reset after stale processing (attempt ${retryCount}/${MAX_RETRIES})`,
            },
        });
        return reset.count === 1 ? "reset" : null;
    }

    return prisma.$transaction(async (tx) => {
        const failed = await tx.track.updateMany({
            where,
            data: {
                ...data,
                analysisStatus: "failed",
                analysisError: `Exceeded ${MAX_RETRIES} retry attempts (stale processing)`,
            },
        });
        if (failed.count !== 1) return null;
        await enrichmentFailureService.recordFailure(
            {
                entityType: "audio",
                entityId: track.id,
                entityName: `${track.album.artist.name} - ${track.title}`,
                errorMessage: `Analysis timed out ${MAX_RETRIES} times - track may be corrupted or unsupported`,
                errorCode: "MAX_RETRIES_EXCEEDED",
                metadata: { filePath: track.filePath, retryCount },
            },
            tx,
        );
        return "permanentlyFailed" as const;
    });
}

class AudioAnalysisCleanupService {
    private state: CircuitState = "closed";
    private failureCount = 0;
    private lastFailureTime: Date | null = null;

    private shouldAttemptReset(): boolean {
        if (!this.lastFailureTime) return false;
        const timeSinceFailure = Date.now() - this.lastFailureTime.getTime();
        return timeSinceFailure >= CIRCUIT_BREAKER_WINDOW_MS;
    }

    private onSuccess(): void {
        if (this.state === "half-open") {
            log.info(
                `Circuit breaker CLOSED - recovery successful after ${this.failureCount} failures`,
            );
            this.state = "closed";
            this.failureCount = 0;
            this.lastFailureTime = null;
        } else if (this.state === "closed" && this.failureCount > 0) {
            log.debug("Resetting failure counter on success");
            this.failureCount = 0;
            this.lastFailureTime = null;
        }
    }

    private onFailure(): void {
        // Count cleanup runs, not individual tracks -- a single batch of stale
        // tracks shouldn't immediately trip the breaker
        this.failureCount += 1;
        this.lastFailureTime = new Date();

        if (this.state === "half-open") {
            this.state = "open";
            log.warn(
                `Circuit breaker REOPENED - recovery attempt failed (${this.failureCount} total failures)`,
            );
        } else if (this.failureCount >= CIRCUIT_BREAKER_THRESHOLD) {
            this.state = "open";
            log.warn(
                `Circuit breaker OPEN - ${this.failureCount} failures in window. ` +
                    `Pausing audio analysis queuing until analyzer shows signs of life.`,
            );
        }
    }

    isCircuitOpen(): boolean {
        if (this.state === "open" && this.shouldAttemptReset()) {
            this.state = "half-open";
            log.info(
                `Circuit breaker HALF-OPEN - attempting recovery after ${
                    CIRCUIT_BREAKER_WINDOW_MS / 60000
                } minute cooldown`,
            );
        }
        return this.state === "open";
    }

    recordSuccess(): void {
        this.onSuccess();
    }

    async cleanupStaleProcessing(): Promise<{
        reset: number;
        permanentlyFailed: number;
        recovered: number;
    }> {
        const cutoff = new Date(
            Date.now() - STALE_THRESHOLD_MINUTES * 60 * 1000,
        );

        // Only the analyzer can complete a claim by writing audio features.
        // Each successful transition leaves the bounded page for the next sweep.
        const tracks = await loadStaleClaims(cutoff);
        const counts = { reset: 0, permanentlyFailed: 0, recovered: 0 };
        for (const track of tracks) {
            const outcome = await releaseClaim(track);
            if (outcome) counts[outcome] += 1;
        }
        if (counts.reset || counts.permanentlyFailed) {
            this.onFailure();
            log.debug("Stale claim cleanup complete", counts);
        }
        return counts;
    }

    async getStats(): Promise<{
        pending: number;
        processing: number;
        completed: number;
        failed: number;
        circuitOpen: boolean;
        circuitState: CircuitState;
        failureCount: number;
    }> {
        const [pending, processing, completed, failed] = await Promise.all([
            prisma.track.count({
                where: { analysisStatus: "pending", ...LOCAL_TRACK_WHERE },
            }),
            prisma.track.count({
                where: { analysisStatus: "processing", ...LOCAL_TRACK_WHERE },
            }),
            prisma.track.count({
                where: { analysisStatus: "completed", ...LOCAL_TRACK_WHERE },
            }),
            prisma.track.count({
                where: { analysisStatus: "failed", ...LOCAL_TRACK_WHERE },
            }),
        ]);

        return {
            pending,
            processing,
            completed,
            failed,
            circuitOpen: this.state === "open",
            circuitState: this.state,
            failureCount: this.failureCount,
        };
    }
}

export const audioAnalysisCleanupService = new AudioAnalysisCleanupService();
