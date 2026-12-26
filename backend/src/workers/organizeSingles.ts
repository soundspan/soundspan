/**
 * Organization worker for Singles directory
 *
 * With direct slsk-client integration, downloads go straight to
 * Singles/Artist/Album/. This file only closes legacy SLSKD jobs.
 */

import { logger } from "../utils/logger";
import { sessionLog } from "../utils/playlistLogger";
import { prisma } from "../utils/db";

const log = logger.child("OrganizeSingles");

/**
 * Clean up any legacy SLSKD download jobs that are stuck in processing
 * This handles the transition from SLSKD to direct slsk-client
 */
async function cleanupLegacySlskdJobs(): Promise<void> {
    try {
        // Find any old SLSKD jobs that are still processing
        const legacyJobs = await prisma.downloadJob.findMany({
            where: {
                status: "processing",
                metadata: {
                    path: ["source"],
                    equals: "slskd",
                },
            },
        });

        if (legacyJobs.length > 0) {
            sessionLog(
                "ORGANIZE",
                `Found ${legacyJobs.length} legacy SLSKD jobs to clean up`,
            );

            for (const job of legacyJobs) {
                await failDownloadJob(
                    job.id,
                    "SLSKD integration replaced with direct Soulseek connection",
                );
                sessionLog(
                    "ORGANIZE",
                    `Marked legacy job ${job.id} (${job.subject}) as failed`,
                );
            }
        }
    } catch (err: any) {
        log.warn("Failed to clean up legacy jobs", err);
        sessionLog(
            "ORGANIZE",
            "Failed to clean up legacy jobs (detail in server log)",
            "WARN",
        );
    }
}

/**
 * Main organization function
 * With direct slsk-client, this only handles cleanup
 */
export async function organizeSingles(): Promise<void> {
    sessionLog("ORGANIZE", "=== STARTING SINGLES ORGANIZATION ===");

    // Clean up any legacy SLSKD jobs
    await cleanupLegacySlskdJobs();

    sessionLog("ORGANIZE", "=== ORGANIZATION COMPLETE ===");
}

/**
 * Queue organization task
 * With direct slsk-client, this is a simple one-shot task
 */
export async function queueOrganizeSingles(): Promise<void> {
    log.debug("Running organization task...");

    try {
        await organizeSingles();
        log.debug("Organization complete");
    } catch (err: any) {
        log.error("Organization failed", err);
    }
}
import { failDownloadJob } from "../services/downloadJobStatus";
