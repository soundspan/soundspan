/**
 * Rules shared by the music data that comes from several services. Last.fm goes
 * first, because its data is richer. It answers only for a key whose owner has
 * Pro. Deezer answers for everyone and needs no key.
 */
import { logger as rootLogger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { withinBudget } from "../../utils/withTimeout";
import { LastFmAccessError } from "../lastfmAccess";

const PAGE_WAIT_MS = 4000;

const log = () => rootLogger.child("MusicData");

/** One service that can answer a question with a list. */
export interface Source<Item> {
    name: "lastfm" | "deezer";
    load: () => Promise<Item[]>;
}

/**
 * Ask one service after the other until one knows something. An empty list
 * means that no service knows more. Throws when the services that could have
 * known more failed.
 */
export async function askSources<Item>(
    sources: readonly Source<Item>[],
): Promise<Item[]> {
    let failure: unknown = null;
    for (const { name, load } of sources) {
        try {
            const items = await load();
            if (items.length > 0) return items;
        } catch (error) {
            // Most keys may not read data. That is a normal state.
            if (error instanceof LastFmAccessError) continue;
            log().warn("Music data request failed", { source: name, error });
            failure = error;
        }
    }
    if (failure) throw failure;
    return [];
}

/**
 * Wait only briefly for data that a page can do without. A service that asks
 * for a pause must not hold up the whole page. The lookup goes on and fills
 * the cache for the next visit.
 */
export async function withinPageTime<Item>(
    load: () => Promise<Item[]>,
): Promise<Item[]> {
    try {
        return await withinBudget(load, Date.now() + PAGE_WAIT_MS);
    } catch (error) {
        log().debug("Music data came too late for the page", { error });
        return [];
    }
}

/**
 * Keep the answer of a service in Redis. A cache failure only costs a request.
 * An empty answer is not kept, because it can stem from a problem of the service.
 */
export async function cached<Value>(
    key: string,
    ttlSeconds: number,
    load: () => Promise<Value>,
): Promise<Value> {
    const cacheKey = `music-data:${key}`;
    try {
        const stored = await redisClient.get(cacheKey);
        if (stored) return JSON.parse(stored) as Value;
    } catch (error) {
        log().debug("Music data cache read failed", { error });
    }
    const value = await load();
    if (value === null || (Array.isArray(value) && value.length === 0))
        return value;
    try {
        await redisClient.setEx(cacheKey, ttlSeconds, JSON.stringify(value));
    } catch (error) {
        log().debug("Music data cache write failed", { error });
    }
    return value;
}
