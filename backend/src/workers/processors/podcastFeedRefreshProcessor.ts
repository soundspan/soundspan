/** Refreshes stored podcast feeds, whatever the state of music enrichment. */
import { refreshPodcastFeed } from "../../services/podcastFeedRefresh";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { withPrismaRetry } from "../../utils/prismaRetry";
import { getRuntimeDrainSignal } from "../../utils/runtimeLifecycle";
import { runWithSchedulerClaim } from "../../utils/schedulerClaim";
import { withTimeout } from "../../utils/withTimeout";

const log = logger.child("PodcastFeedRefresh");
/** A feed is due one hour after its last successful refresh. */
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const FEED_TIMEOUT_MS = 30_000;
/** Other maintenance jobs wait for this one. */
const RUN_BUDGET_MS = 5 * 60 * 1000;
/** Outlasts the budget and the last feed, including its cancellation. */
const CLAIM_TTL_MS = 10 * 60 * 1000;

type DueFeed = { id: string; title: string };

/**
 * The feed that this worker tried last. A failed feed stays due, so each run
 * starts behind this one. Otherwise, feeds that hang could use up the time of
 * every run before the others get a turn.
 */
let lastTriedId = "";

async function loadDueFeeds(signal: AbortSignal): Promise<DueFeed[]> {
    const dueBefore = new Date(Date.now() - REFRESH_INTERVAL_MS);
    return withPrismaRetry(
        "podcastFeedRefresh.podcast.findMany",
        () =>
            prisma.podcast.findMany({
                where: { lastRefreshed: { lt: dueBefore } },
                select: { id: true, title: true },
            }),
        { signal },
    );
}

/** Order feeds by ID, starting behind the given one. */
function startBehind(feeds: readonly DueFeed[], id: string): DueFeed[] {
    const ordered = [...feeds].sort((a, b) => (a.id < b.id ? -1 : 1));
    return [
        ...ordered.filter((feed) => feed.id > id),
        ...ordered.filter((feed) => feed.id <= id),
    ];
}

/** Returns false for a failed feed, so that the run continues with the next one. */
async function refreshFeed(
    feed: DueFeed,
    shutdown: AbortSignal,
): Promise<boolean> {
    try {
        const result = await withTimeout(
            (signal) => refreshPodcastFeed(feed.id, signal),
            FEED_TIMEOUT_MS,
            `podcast feed refresh of ${feed.title}`,
            { result: true, logger: log },
        );
        return result.ok;
    } catch (error) {
        if (shutdown.aborted) return false;
        log.error(`Failed to refresh podcast ${feed.title}`, error);
        return false;
    }
}

async function refreshDueFeeds(): Promise<void> {
    const shutdown = getRuntimeDrainSignal();
    const deadlineMs = Date.now() + RUN_BUDGET_MS;
    const feeds = startBehind(await loadDueFeeds(shutdown), lastTriedId);
    let tried = 0;
    let refreshed = 0;
    for (const feed of feeds) {
        if (shutdown.aborted || Date.now() >= deadlineMs) break;
        lastTriedId = feed.id;
        tried += 1;
        if (await refreshFeed(feed, shutdown)) refreshed += 1;
    }
    if (feeds.length > 0) {
        log.info("Podcast feeds refreshed", {
            due: feeds.length,
            tried,
            refreshed,
        });
    }
}

/**
 * Refresh every due feed, one after the other, within one time budget. Returns
 * false when another worker is already doing it.
 */
export async function processPodcastFeedRefresh(): Promise<boolean> {
    const claim = await runWithSchedulerClaim(
        "scheduler-claim:podcast-feed-refresh",
        CLAIM_TTL_MS,
        "podcast feed refresh",
        refreshDueFeeds,
    );
    return claim.acquired;
}
