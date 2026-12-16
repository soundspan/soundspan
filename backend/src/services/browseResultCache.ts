import type { z } from "zod";
import { logger } from "../utils/logger";
import { coalesceInFlightByKey } from "../utils/singleflight";
import { buildSha256CacheKey } from "./cacheHelpers";

const log = logger.child("BrowseResultCache");
const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 256;
// At most 64 MiB of encoded replies per cache. Larger responses still reach the caller.
const ENTRY_BYTES = 256 * 1024;

interface Entry {
    payload: Buffer;
    expiresAt: number;
}

/** All provider fill slots are occupied. Existing reads may still be joined. */
export class BrowseCacheBusy extends Error {
    constructor() {
        super("Browse requests are busy");
        this.name = "BrowseCacheBusy";
    }
}

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input);
    if (!result.success) throw new Error("Invalid browse result");
    return result.data;
}

/** Store validated, scoped snapshots in one API process. Callers own access checks. */
export class BrowseResultCache<T extends object> {
    private readonly entries = new Map<string, Entry>();
    private readonly pending = new Map<string, Promise<T>>();
    private generation = 0;

    constructor(private readonly maxFills: number) {
        if (
            !Number.isInteger(maxFills) ||
            maxFills < 1 ||
            maxFills > MAX_ENTRIES
        )
            throw new RangeError("Invalid browse concurrency");
    }

    /** Retire settled data and prevent older fills from publishing over a reset. */
    clear(): void {
        this.generation++;
        this.entries.clear();
    }

    /** Check the cache schema and share a single load per complete request identity. */
    async read(
        identity: readonly (string | number)[],
        schema: z.ZodType<T>,
        load: () => Promise<unknown>,
    ): Promise<T> {
        const generation = this.generation;
        const key = buildSha256CacheKey({
            identity: JSON.stringify(["browse:v1", generation, ...identity]),
            length: 64,
        });
        const cached = this.lookup(key, schema);
        if (cached) return cached;
        if (!this.pending.has(key) && this.pending.size >= this.maxFills) {
            log.debug("Browse cache busy");
            throw new BrowseCacheBusy();
        }
        return coalesceInFlightByKey(
            this.pending,
            key,
            () => this.fill(key, generation, schema, load),
            {
                onCoalescedWait: () => log.debug("Joined browse request"),
            },
        );
    }

    private lookup(key: string, schema: z.ZodType<T>): T | undefined {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= Date.now()) {
            this.entries.delete(key);
            log.debug("Browse cache expired");
            return undefined;
        }
        try {
            const hit = validate(
                schema,
                JSON.parse(entry.payload.toString("utf8")),
            );
            log.debug("Browse cache hit");
            return hit;
        } catch {
            this.entries.delete(key);
            log.debug("Discarded invalid browse cache entry");
            return undefined;
        }
    }

    private async fill(
        key: string,
        generation: number,
        schema: z.ZodType<T>,
        load: () => Promise<unknown>,
    ): Promise<T> {
        const start = Date.now();
        try {
            const result = validate(schema, await load());
            if (this.generation === generation) this.store(key, result);
            return result;
        } catch (error) {
            log.debug("Browse cache fill failed");
            throw error;
        } finally {
            log.debug("Browse cache miss", {
                elapsedMs: Date.now() - start,
                active: this.pending.size,
            });
        }
    }

    private store(key: string, result: T): void {
        const json = JSON.stringify(result);
        if (Buffer.byteLength(json) > ENTRY_BYTES) {
            log.debug("Skipped large browse result");
            return;
        }
        if (this.entries.size >= MAX_ENTRIES) {
            const oldest = this.entries.keys().next();
            if (!oldest.done) this.entries.delete(oldest.value);
            log.debug("Evicted oldest browse cache entry");
        }
        this.entries.set(key, {
            payload: Buffer.from(json),
            expiresAt: Date.now() + TTL_MS,
        });
    }
}
