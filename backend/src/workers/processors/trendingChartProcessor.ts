/** Refreshes the chart behind Trending Now, so that pages read stored rows. */
import { config } from "../../config";
import { lastFmService } from "../../services/lastfm";
import {
    fillSongFacts,
    refreshChart,
} from "../../services/listenerDiscovery/chartSongs";
import { logger } from "../../utils/logger";
import { runWithSchedulerClaim } from "../../utils/schedulerClaim";

const log = logger.child("TrendingChart");
/** Other maintenance jobs wait for this one. */
const RUN_BUDGET_MS = 5 * 60 * 1000;
const CLAIM_TTL_MS = 10 * 60 * 1000;

async function updateChart(): Promise<void> {
    const now = new Date();
    const deadlineMs = now.getTime() + RUN_BUDGET_MS;
    try {
        await refreshChart(now);
    } catch (error) {
        // The stored songs can still lack covers.
        log.warn("Could not refresh the chart", { error });
    }
    const filled = await fillSongFacts(now, deadlineMs);
    log.info("Trending chart updated", { filled });
}

/** Update the stored chart. Returns false when the job had nothing to do. */
export async function processTrendingChart(): Promise<boolean> {
    if (!config.features.discovery) return false;
    if (!(await lastFmService.isConfigured())) return false;
    const claim = await runWithSchedulerClaim(
        "scheduler-claim:trending-chart",
        CLAIM_TTL_MS,
        "trending chart",
        updateChart,
    );
    return claim.acquired;
}
