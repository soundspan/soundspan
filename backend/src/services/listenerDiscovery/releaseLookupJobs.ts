/** Queues lookups of new releases for the worker. */
import { releaseLookupQueue } from "../../workers/queues";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { withinBudget } from "../../utils/withTimeout";
import { loadActiveListeners } from "./activeListeners";
import { pruneReleases } from "./recentReleases";

const log = logger.child("ReleaseLookupJobs");

/** An open page asks often. MusicBrainz gets a pause after a failed lookup. */
const REQUEST_PAUSE_SECONDS = 2 * 60;
/** A page does not wait longer for Redis. */
const REQUEST_BUDGET_MS = 500;
/** Other scheduled jobs wait for this one. */
const SCHEDULE_BUDGET_MS = 30_000;

/** Bull name of a lookup for one listener. */
export const RELEASE_LOOKUP_JOB_NAME = "release-lookup";

/** Payload of a lookup job. */
export interface ReleaseLookupJobData {
    userId: string;
}

async function queueVisitLookup(userId: string): Promise<void> {
    const isFirst = await redisClient.set(
        `release-lookup:requested:${userId}`,
        "1",
        { NX: true, EX: REQUEST_PAUSE_SECONDS },
    );
    if (!isFirst) return;
    await releaseLookupQueue.add(
        RELEASE_LOOKUP_JOB_NAME,
        { userId },
        // Bull runs priority 1 before the scheduled jobs.
        { jobId: `release-lookup:visit:${userId}`, priority: 1 },
    );
}

/**
 * Look up releases for a listener whose artists have no recent lookup. Repeated
 * calls within two minutes share one job. The page still loads when Redis is
 * unavailable.
 */
export async function requestReleaseLookup(userId: string): Promise<void> {
    try {
        await withinBudget(
            () => queueVisitLookup(userId),
            Date.now() + REQUEST_BUDGET_MS,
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
    const jobs = listeners.map((userId) => ({
        name: RELEASE_LOOKUP_JOB_NAME,
        data: { userId },
        opts: { jobId: `release-lookup:scheduled:${userId}`, priority: 10 },
    }));
    await withinBudget(
        () => releaseLookupQueue.addBulk(jobs),
        Date.now() + SCHEDULE_BUDGET_MS,
    );
    return listeners.length;
}
