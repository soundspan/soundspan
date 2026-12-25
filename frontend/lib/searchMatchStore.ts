/** A song as one streaming service describes it. */
export interface StreamingCopy {
    title: string;
    artist: string;
    album: string | null;
    durationSec: number | null;
    /** Only the search knows the cover. A match by text does not tell it. */
    image?: string | null;
}

/** A streaming-provider match for one external search row. */
export interface SearchProviderMatch {
    source: "tidal" | "youtube";
    tidalTrackId?: number;
    youtubeVideoId?: string;
    duration?: number;
    /** What the service calls the song. */
    copy?: StreamingCopy;
}

interface StoredMatch {
    /** Null means that no service has the song. */
    match: SearchProviderMatch | null;
    expiresAt: number;
}

// A service can gain a song or come back, so a miss does not last. Neither does
// a match that was found while a preferred service could not be asked.
const RECHECK_MS = 5 * 60 * 1000;
const AVAILABILITY_TTL_MS = 60_000;

const matches = new Map<string, StoredMatch>();
const pending = new Set<string>();
/** How many lists show a song. */
const wanted = new Map<string, number>();
const availability = new Map<string, { value: boolean; checkedAt: number }>();
let generation = 0;
const listeners = new Set<() => void>();
let version = 0;

function publish(): void {
    version += 1;
    listeners.forEach((listener) => listener());
}

/** Streaming matches of search rows, shared by every list on the page. */
export const searchMatchStore = {
    subscribe(listener: () => void): () => void {
        listeners.add(listener);
        return () => void listeners.delete(listener);
    },
    /** Changes whenever the stored matches change. */
    version: (): number => version,
    /** The last known match. It stays playable until a new lookup replaces it. */
    read: (key: string): SearchProviderMatch | null =>
        matches.get(key)?.match ?? null,
    /** Tells a song that no service has from one that was never looked up. */
    isKnown: (key: string): boolean => matches.has(key),
    /** False when the song needs a lookup, for the first time or again. */
    isFresh(key: string): boolean {
        const stored = matches.get(key);
        return stored !== undefined && stored.expiresAt > Date.now();
    },
    /**
     * Keep final matches for the session. Others are asked again later. Two
     * lookups can overlap, so a miss never replaces a match that is still fresh.
     */
    save(
        found: Iterable<readonly [string, SearchProviderMatch | null]>,
        { isFinal = true } = {},
    ): void {
        const now = Date.now();
        for (const [key, match] of found) {
            const known = matches.get(key);
            if (!match && known?.match && known.expiresAt > now) continue;
            matches.set(key, {
                match,
                expiresAt: match && isFinal ? Infinity : now + RECHECK_MS,
            });
        }
        publish();
    },
    isPending: (key: string): boolean => pending.has(key),
    /**
     * Mark songs as being looked up. Call the result when the answer is in, or
     * earlier for songs that get none. It reports false when the account
     * changed meanwhile, so the answer is void.
     */
    claim(keys: readonly string[]): (done?: readonly string[]) => boolean {
        const claimed = generation;
        const own = new Set(keys);
        keys.forEach((key) => pending.add(key));
        return (done = keys) => {
            if (claimed !== generation) return false;
            // Another lookup can have claimed one of the other keys.
            done.filter((key) => own.has(key)).forEach((key) =>
                pending.delete(key),
            );
            return true;
        };
    },
    /** Note that a list shows these songs. Call the result when it stops. */
    want(keys: readonly string[]): () => void {
        const change = (key: string, by: number) => {
            const count = (wanted.get(key) ?? 0) + by;
            if (count > 0) wanted.set(key, count);
            else wanted.delete(key);
        };
        keys.forEach((key) => change(key, 1));
        return () => keys.forEach((key) => change(key, -1));
    },
    isWanted: (key: string): boolean => wanted.has(key),
    /** Watch for an account change. The result reports false after one. */
    watch(): () => boolean {
        const started = generation;
        return () => started === generation;
    },
    /** Read or refresh whether a service can play. A failed check is not kept. */
    async isAvailable(
        key: string,
        check: () => Promise<boolean>,
    ): Promise<boolean> {
        const known = availability.get(key);
        if (known && Date.now() - known.checkedAt < AVAILABILITY_TTL_MS)
            return known.value;
        const started = generation;
        const value = await check();
        if (started === generation)
            availability.set(key, { value, checkedAt: Date.now() });
        return value;
    },
    /** Start over, because the listener or a provider account changed. */
    clear(): void {
        generation += 1;
        matches.clear();
        pending.clear();
        availability.clear();
        publish();
    },
};
