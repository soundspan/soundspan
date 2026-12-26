/** Refreshes the chart behind Trending Now, so that pages read stored rows. */
import { config } from "../../config";
import { lastFmService } from "../../services/lastfm";
import {
    fillSongFacts,
    refreshChart,
} from "../../services/listenerDiscovery/chartSongs";
import { logger } from "../../utils/logger";
import { runWithSchedulerClaim } from "../../utils/schedulerClaim";
import { getSystemSettings } from "../../utils/systemSettings";

const log = logger.child("TrendingChart");
/** Other maintenance jobs wait for this one. */
const RUN_BUDGET_MS = 5 * 60 * 1000;
const CLAIM_TTL_MS = 10 * 60 * 1000;

async function updateChart(): Promise<void> {
    const now = new Date();
    const deadlineMs = now.getTime() + RUN_BUDGET_MS;
    const [refresh] = await Promise.allSettled([refreshChart(now, deadlineMs)]);
    // The stored songs can still lack covers when the chart cannot be read.
    const filled = await fillSongFacts(now, deadlineMs);
    log.info("Chart songs looked up", { filled });
    if (refresh.status === "rejected") throw refresh.reason;
}

/** Update the stored chart. Returns false when the job had nothing to do. */
export async function processTrendingChart(): Promise<boolean> {
    if (!config.features.discovery) return false;
    // An admin can add the key while the worker runs.
    await getSystemSettings(true);
    await lastFmService.refreshApiKey();
    if (!(await lastFmService.isConfigured())) return false;
    const claim = await runWithSchedulerClaim(
        "scheduler-claim:trending-chart",
        CLAIM_TTL_MS,
        "trending chart",
        updateChart,
    );
    return claim.acquired;
}
