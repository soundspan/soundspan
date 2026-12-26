/**
 * Rules shared by the music data that comes from several services. Last.fm goes
 * first, because its data is richer. It answers only for a key whose owner has
 * Pro. ListenBrainz and Deezer answer for everyone and need no key.
 */
import { logger as rootLogger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { withinBudget } from "../../utils/withTimeout";
import { LastFmAccessError } from "../lastfmAccess";

const PAGE_WAIT_MS = 4000;
const CACHE_READ_MS = 500;

const log = () => rootLogger.child("MusicData");

/** One service that can answer a question with a list. */
export interface Source<Item> {
    name: "lastfm" | "listenbrainz" | "deezer";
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

/** Turn a failed lookup into an empty answer, for callers that only show it. */
export async function answerOrNothing<Item>(
    answer: Promise<Item[]>,
): Promise<Item[]> {
    try {
        return await answer;
    } catch (error) {
        log().debug("Music data lookup failed", { error });
        return [];
    }
}

/**
 * Wait only briefly for data that a page can do without. A service that asks
 * for a pause must not hold up the whole page. The lookup goes on and fills
 * the cache for the next visit.
 */
export async function withinPageTime<Item>(
    load: () => Promise<Item[]>,
): Promise<Item[]> {
    return answerOrNothing(withinBudget(load, Date.now() + PAGE_WAIT_MS));
}

/** Read the cache. A slow or lost Redis must not hold up a download. */
async function readCache(key: string): Promise<string | null> {
    // The client queues commands without a limit while it reconnects.
    if (redisClient.isReady === false) return null;
    try {
        return await withinBudget(
            () => redisClient.get(key),
            Date.now() + CACHE_READ_MS,
        );
    } catch (error) {
        log().debug("Music data cache read failed", { error });
        return null;
    }
}

function writeCache(key: string, ttlSeconds: number, value: string): void {
    if (redisClient.isReady === false) return;
    redisClient
        .setEx(key, ttlSeconds, value)
        .catch((error: unknown) =>
            log().debug("Music data cache write failed", { error }),
        );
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
    const stored = await readCache(cacheKey);
    if (stored) return JSON.parse(stored) as Value;
    const value = await load();
    if (value === null || (Array.isArray(value) && value.length === 0))
        return value;
    writeCache(cacheKey, ttlSeconds, JSON.stringify(value));
    return value;
}
