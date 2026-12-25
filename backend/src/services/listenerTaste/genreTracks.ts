/**
 * Songs that stand for a listener's picked genres. The selection is random, so
 * it is kept for a day: every page and the worker then follow the same artists.
 */
import { createHash } from "node:crypto";
import { logger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { withinBudget } from "../../utils/withTimeout";
import { selectTasteTrackIds } from "./tasteHints";

const log = logger.child("GenreTracks");
const DAY_SECONDS = 24 * 60 * 60;
/** A page does not wait longer for Redis. */
const CACHE_BUDGET_MS = 250;
/** Songs sampled to find artists of the picked genres. */
const GENRE_TRACKS = 20;

function cacheKey(userId: string, genres: readonly string[], now: Date) {
    const picks = createHash("sha256")
        .update(JSON.stringify([...genres].sort()))
        .digest("hex")
        .slice(0, 16);
    return `taste:genre-tracks:${userId}:${now.toISOString().slice(0, 10)}:${picks}`;
}

async function readTracks(key: string): Promise<string[] | null> {
    try {
        const raw = await withinBudget(
            () => redisClient.get(key),
            Date.now() + CACHE_BUDGET_MS,
        );
        const stored: unknown = JSON.parse(raw ?? "");
        const isValid =
            Array.isArray(stored) &&
            stored.every((id) => typeof id === "string");
        return isValid ? stored : null;
    } catch {
        // Missing, damaged or out of reach. The caller selects again.
        return null;
    }
}

/** Keep a selection. Returns false when another request kept one before. */
async function keepTracks(key: string, trackIds: string[]): Promise<boolean> {
    try {
        const kept = await withinBudget(
            () =>
                redisClient.set(key, JSON.stringify(trackIds), {
                    NX: true,
                    EX: DAY_SECONDS,
                }),
            Date.now() + CACHE_BUDGET_MS,
        );
        return kept !== null;
    } catch {
        log.debug("Could not keep the songs of the picked genres");
        return true;
    }
}

/** Ids of the songs that stand for the genres on the day that contains `now`. */
export async function loadGenreTrackIds(
    userId: string,
    genres: string[],
    now: Date,
): Promise<string[]> {
    const key = cacheKey(userId, genres, now);
    const stored = await readTracks(key);
    if (stored) return stored;
    const trackIds = await selectTasteTrackIds({
        userId,
        choices: { artistIds: [], genres },
        limit: GENRE_TRACKS,
    });
    if (await keepTracks(key, trackIds)) return trackIds;
    return (await readTracks(key)) ?? trackIds;
}
