import { config } from "../config";
import {
    type MappingPosition,
    retireOrphanedMappings,
} from "../services/trackMappingHealth";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";

const log = logger.child("TrackMappingStaleness");

let stalenessInterval: ReturnType<typeof setInterval> | null = null;
let stalenessRunInFlight = false;
let position: MappingPosition | undefined;

async function runTrackMappingStalenessCheck(): Promise<void> {
    if (stalenessRunInFlight) return;
    stalenessRunInFlight = true;
    try {
        const { next, ...result } = await retireOrphanedMappings(
            prisma,
            new Date(),
            position,
        );
        position = next;
        if (result.failed) log.warn("Track mapping check incomplete", result);
        else if (result.marked)
            log.info("Track mapping check complete", result);
    } catch {
        log.error("Track mapping check failed");
    } finally {
        stalenessRunInFlight = false;
    }
}

/**
 * Starts periodic stale-mapping detection for remote track mappings.
 */
export function startTrackMappingStalenessWorker(): void {
    if (stalenessInterval) return;

    const intervalMs = config.workers.trackMappingStalenessIntervalMs;
    stalenessInterval = setInterval(() => {
        void runTrackMappingStalenessCheck();
    }, intervalMs);
    if (typeof stalenessInterval.unref === "function") {
        stalenessInterval.unref();
    }
    void runTrackMappingStalenessCheck();
    log.info("Worker started", { intervalMs });
}

/**
 * Stops the periodic stale-mapping worker if it is running.
 */
export function stopTrackMappingStalenessWorker(): void {
    if (!stalenessInterval) return;
    clearInterval(stalenessInterval);
    stalenessInterval = null;
}
