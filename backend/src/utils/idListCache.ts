import pLimit from "p-limit";
import { coalesceInFlightByKey } from "./singleflight";

/** Limits of one cache. The memory use follows from `maxIds`. */
export interface IdListCacheLimits {
    ttlMs: number;
    maxEntries: number;
    /** Ids in all lists together. A longer list is returned but not kept. */
    maxIds: number;
    /** Computations that run at the same time. Others wait for their turn. */
    maxRunning: number;
}

interface Entry {
    ids: readonly string[];
    expiresAt: number;
}

/**
 * Keeps computed id lists in this process for a short time. Requests for one
 * key that arrive together share one computation. A failed one is not kept.
 * Callers check access and visibility when they load the rows of the ids.
 */
export class IdListCache {
    /** All entries live equally long, so the oldest one is first. */
    private readonly entries = new Map<string, Entry>();
    private readonly pending = new Map<string, Promise<readonly string[]>>();
    private readonly slots: ReturnType<typeof pLimit>;
    private idCount = 0;

    constructor(private readonly limits: IdListCacheLimits) {
        this.slots = pLimit(limits.maxRunning);
    }

    /** Returns the kept list of the key, or computes and keeps it. */
    async read(
        key: string,
        compute: () => Promise<readonly string[]>,
    ): Promise<readonly string[]> {
        this.dropExpired();
        const entry = this.entries.get(key);
        if (entry) return entry.ids;
        return coalesceInFlightByKey(this.pending, key, async () => {
            const ids = await this.slots(compute);
            this.store(key, ids);
            return ids;
        });
    }

    private store(key: string, ids: readonly string[]): void {
        const { ttlMs, maxEntries, maxIds } = this.limits;
        if (ids.length > maxIds) return;
        this.drop(key);
        for (const oldest of this.entries.keys()) {
            const fits =
                this.entries.size < maxEntries &&
                this.idCount + ids.length <= maxIds;
            if (fits) break;
            this.drop(oldest);
        }
        this.entries.set(key, { ids, expiresAt: Date.now() + ttlMs });
        this.idCount += ids.length;
    }

    private dropExpired(): void {
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt > Date.now()) return;
            this.drop(key);
        }
    }

    private drop(key: string): void {
        this.idCount -= this.entries.get(key)?.ids.length ?? 0;
        this.entries.delete(key);
    }
}
