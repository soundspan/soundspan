/** Queues lookups of new releases for the worker. */
import { releaseLookupQueue } from "../../workers/queues";
import { logger } from "../../utils/logger";
import { loadActiveListeners } from "./activeListeners";
import { pruneReleases } from "./recentReleases";

const log = logger.child("ReleaseLookupJobs");

/** Bull name of a lookup for one listener. */
export const RELEASE_LOOKUP_JOB_NAME = "release-lookup";

/** Payload of a lookup job. */
export interface ReleaseLookupJobData {
    userId: string;
}

/**
 * Look up releases for a listener who is waiting for the first ones. Repeated
 * calls share one job. The page still loads when the queue is unavailable.
 */
export async function requestReleaseLookup(userId: string): Promise<void> {
    try {
        await releaseLookupQueue.add(
            RELEASE_LOOKUP_JOB_NAME,
            { userId },
            // Bull runs priority 1 before the scheduled jobs.
            { jobId: `release-lookup:visit:${userId}`, priority: 1 },
        );
    } catch (error) {
        log.warn("Could not queue a release lookup", { error });
    }
}

/** Queue one lookup for every active listener and drop outdated rows. */
export async function queueReleaseLookups(
    now: Date = new Date(),
): Promise<number> {
    await pruneReleases(now);
    const listeners = await loadActiveListeners(now);
    await releaseLookupQueue.addBulk(
        listeners.map((userId) => ({
            name: RELEASE_LOOKUP_JOB_NAME,
            data: { userId },
            opts: {
                jobId: `release-lookup:scheduled:${userId}`,
                priority: 10,
            },
        })),
    );
    return listeners.length;
}
