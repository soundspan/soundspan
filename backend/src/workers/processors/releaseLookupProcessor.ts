/**
 * Looks up the releases of the artists that one listener follows, and the
 * covers of the next shelf. Page loads can then read stored data only.
 */
import type Bull from "bull";
import pLimit from "p-limit";
import { listShelfCovers } from "../../services/listenerDiscovery/newReleases";
import {
    ARTISTS_PER_LOOKUP,
    findDueArtists,
    refreshReleases,
} from "../../services/listenerDiscovery/recentReleases";
import { loadArtistWeights } from "../../services/listenerDiscovery/releaseArtists";
import type { ReleaseLookupJobData } from "../../services/listenerDiscovery/releaseLookupJobs";
import {
    loadLibrarySeeds,
    loadTasteProfile,
} from "../../services/listenerTaste/tasteProfile";
import type { TasteProfile } from "../../services/listenerTaste/tasteProfilePolicy";
import { resolveAlbumCover } from "../../services/metadata/albumCoverResolver";
import { chunkArray } from "../../utils/async";
import { logger } from "../../utils/logger";
import { withinBudget } from "../../utils/withTimeout";

const log = logger.child("ReleaseLookup");
/** Other listeners wait for this job, so it stops after five minutes. */
const JOB_BUDGET_MS = 5 * 60 * 1000;
const COVER_CONCURRENCY = 2;

/** Followed artists first, then the library artists that can stand in. */
async function listLookupArtists(profile: TasteProfile): Promise<string[]> {
    const followed = await loadArtistWeights(profile.seeds);
    const library = await loadArtistWeights(
        await loadLibrarySeeds(profile.knownKeys),
    );
    return [...followed.keys(), ...library.keys()];
}

/**
 * Look up all due artists. The first failure ends it, because the next query
 * would most likely fail as well. The next job continues.
 */
async function lookUpArtists(
    artistMbids: readonly string[],
    now: Date,
    deadlineMs: number,
): Promise<number> {
    let checked = 0;
    for (const batch of chunkArray([...artistMbids], ARTISTS_PER_LOOKUP)) {
        try {
            await withinBudget(
                () => refreshReleases(batch, now, deadlineMs),
                deadlineMs,
            );
        } catch (error) {
            log.warn("Release lookup stopped early", { checked, error });
            return checked;
        }
        checked += batch.length;
    }
    return checked;
}

async function warmCovers(
    userId: string,
    profile: TasteProfile,
    now: Date,
    deadlineMs: number,
): Promise<void> {
    const covers = await listShelfCovers(userId, profile, now);
    const slots = pLimit(COVER_CONCURRENCY);
    // A missing cover is not an error. The page looks it up again.
    await Promise.allSettled(
        covers.map((cover) =>
            slots(() =>
                withinBudget(() => resolveAlbumCover(cover), deadlineMs),
            ),
        ),
    );
}

/** Prepare new releases for one listener. Returns the artists looked up. */
export async function processReleaseLookup(
    job: Pick<Bull.Job<ReleaseLookupJobData>, "data">,
    now: Date = new Date(),
): Promise<number> {
    const { userId } = job.data;
    const deadlineMs = Date.now() + JOB_BUDGET_MS;
    const profile = await loadTasteProfile(userId, now);
    const due = await findDueArtists(await listLookupArtists(profile), now);
    const checked = await lookUpArtists(due, now, deadlineMs);
    await warmCovers(userId, profile, now, deadlineMs);
    log.debug("Release lookup finished", { due: due.length, checked });
    return checked;
}
