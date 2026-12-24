/**
 * Prepares "Recommended For You" for active listeners: refreshes the similar
 * artists behind it, draws the shelf of the day and looks up its pictures.
 * Page loads can then read stored data only.
 */
import type { Artist } from "@prisma/client";
import pLimit from "p-limit";
import { config } from "../../config";
import {
    MAX_SEEDS,
    prepareArtistSuggestions,
    pruneArtistSuggestions,
} from "../../services/listenerDiscovery/artistSuggestions";
import { loadTasteProfile } from "../../services/listenerTaste/tasteProfile";
import { resolveArtistImage } from "../../services/metadata/artistImageResolver";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { BudgetExpiredError, withinBudget } from "../../utils/withTimeout";
import { refreshSimilarArtists } from "../artistEnrichment";

const log = logger.child("ListenerSuggestions");
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_DAYS = 30;
const MAX_LISTENERS = 500;
const LOOKUP_CONCURRENCY = 2;
/** Other maintenance jobs wait for this one, so it stops after ten minutes. */
const RUN_BUDGET_MS = 10 * 60 * 1000;

interface SuggestionRun {
    now: Date;
    deadlineMs: number;
    /** Artists refreshed in this run. Listeners share many of them. */
    refreshed: Set<string>;
    changed: number;
}

const isOver = (run: SuggestionRun): boolean => Date.now() >= run.deadlineMs;

/** Listeners with a recent play, most recent first. */
async function loadActiveListeners(now: Date): Promise<string[]> {
    const rows = await prisma.play.groupBy({
        by: ["userId"],
        where: {
            playedAt: { gte: new Date(now.getTime() - ACTIVE_DAYS * DAY_MS) },
        },
        _max: { playedAt: true },
        orderBy: { _max: { playedAt: "desc" } },
        take: MAX_LISTENERS,
    });
    return rows.map((row) => row.userId);
}

/**
 * Run lookups until the budget ends. A lookup that is still running then is left
 * behind, so it cannot hold up other jobs. Failures do not stop the rest.
 */
async function runLookups<T>(
    run: SuggestionRun,
    items: readonly T[],
    lookup: (item: T) => Promise<void>,
): Promise<void> {
    const slots = pLimit(LOOKUP_CONCURRENCY);
    const settled = await Promise.allSettled(
        items.map((item) =>
            slots(() => withinBudget(() => lookup(item), run.deadlineMs)),
        ),
    );
    const failed = settled.filter(
        (outcome) =>
            outcome.status === "rejected" &&
            !(outcome.reason instanceof BudgetExpiredError),
    );
    if (failed.length > 0) {
        log.warn("Some suggestion lookups failed", { failed: failed.length });
    }
}

async function refreshSeeds(
    run: SuggestionRun,
    artistIds: string[],
): Promise<void> {
    const ids = artistIds.filter((id) => !run.refreshed.has(id));
    if (ids.length === 0) return;
    const artists = await prisma.artist.findMany({
        where: { id: { in: ids } },
    });
    await runLookups(run, artists, async (artist: Artist) => {
        run.refreshed.add(artist.id);
        if (await refreshSimilarArtists(artist)) run.changed += 1;
    });
}

/** Returns false when the time ran out before the shelf was drawn. */
async function prepareListener(
    run: SuggestionRun,
    userId: string,
): Promise<boolean> {
    const profile = await loadTasteProfile(userId, run.now);
    const seeds = profile.seeds.slice(0, MAX_SEEDS);
    await refreshSeeds(
        run,
        seeds.flatMap((seed) => seed.artistId ?? []),
    );
    if (isOver(run)) return false;
    const artists = await prepareArtistSuggestions(userId, profile, run.now);
    await runLookups(run, artists, async (artist) => {
        await resolveArtistImage(artist);
    });
    return true;
}

/** Outcome of one run. */
export interface ListenerSuggestionsResult {
    skipped: boolean;
    listeners: number;
    prepared: number;
    changed: number;
}

/** Prepare one listener after the other until the time is over. */
async function prepareListeners(
    run: SuggestionRun,
    result: ListenerSuggestionsResult,
): Promise<void> {
    await pruneArtistSuggestions(run.now);
    const listeners = await loadActiveListeners(run.now);
    result.listeners = listeners.length;
    for (const userId of listeners) {
        if (isOver(run)) return;
        try {
            if (await prepareListener(run, userId)) result.prepared += 1;
        } catch (error) {
            log.error("Could not prepare suggestions for a listener", error);
        }
    }
}

/**
 * Prepare suggestions for every active listener within one time budget. Work
 * that is still running at the end, a slow query included, is left behind. It
 * can finish its own atomic write but no further listener is prepared.
 */
export async function processListenerSuggestions(
    now: Date = new Date(),
): Promise<ListenerSuggestionsResult> {
    const result = { skipped: false, listeners: 0, prepared: 0, changed: 0 };
    if (!config.features.discovery) return { ...result, skipped: true };
    const run: SuggestionRun = {
        now,
        deadlineMs: Date.now() + RUN_BUDGET_MS,
        refreshed: new Set(),
        changed: 0,
    };
    try {
        await withinBudget(() => prepareListeners(run, result), run.deadlineMs);
    } catch (error) {
        if (!(error instanceof BudgetExpiredError)) throw error;
        log.warn("Listener suggestions stopped at their time limit");
    }
    const outcome = { ...result, changed: run.changed };
    log.info("Listener suggestions prepared", outcome);
    return outcome;
}
