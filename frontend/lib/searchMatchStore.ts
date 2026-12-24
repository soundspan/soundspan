/** A streaming-provider match for one external search row. */
export interface SearchProviderMatch {
    source: "tidal" | "youtube";
    tidalTrackId?: number;
    youtubeVideoId?: string;
    duration?: number;
}

interface StoredMatch {
    /** Null means that no service has the song. */
    match: SearchProviderMatch | null;
    expiresAt: number;
}

// A service can gain a song or come back, so a miss does not last.
const MISS_TTL_MS = 5 * 60 * 1000;

const matches = new Map<string, StoredMatch>();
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
    /** Undefined when the song still needs a lookup. */
    read(key: string): SearchProviderMatch | null | undefined {
        const stored = matches.get(key);
        return stored && stored.expiresAt > Date.now()
            ? stored.match
            : undefined;
    },
    save(found: Iterable<[string, SearchProviderMatch | null]>): void {
        for (const [key, match] of found)
            matches.set(key, {
                match,
                expiresAt: match ? Infinity : Date.now() + MISS_TTL_MS,
            });
        publish();
    },
    /** Forget every match, because a listener changed a provider account. */
    clear(): void {
        matches.clear();
        publish();
    },
};
