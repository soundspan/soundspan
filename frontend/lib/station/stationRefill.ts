/** Bounded station requests: two retries with backoff, then an explicit failure. */
import type { StationBatch } from "@/lib/api/station";

const RETRY_DELAYS_MS = [1_000, 4_000];

/** Result of one refill. `stale` means that nobody waits for it anymore. */
export type StationRefillResult =
    | { kind: "loaded"; batch: StationBatch }
    | { kind: "failed"; error: unknown }
    | { kind: "stale" };

/** Dependencies of {@link requestStationBatch}. */
export interface StationRefillRequest {
    load: () => Promise<StationBatch>;
    /** False after a tuning, station or account change. */
    isCurrent: () => boolean;
    wait: (ms: number) => Promise<void>;
}

/** Server answers that a retry cannot change. */
export function isPermanent(error: unknown): boolean {
    if (!(error instanceof Error) || !("status" in error)) return false;
    const { status } = error;
    return (
        typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
    );
}

/** Load one batch. Requests run one after the other and stop when stale. */
export async function requestStationBatch({
    load,
    isCurrent,
    wait,
}: StationRefillRequest): Promise<StationRefillResult> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            const batch = await load();
            return isCurrent() ? { kind: "loaded", batch } : { kind: "stale" };
        } catch (error) {
            if (!isCurrent()) return { kind: "stale" };
            const delay = RETRY_DELAYS_MS[attempt];
            if (delay === undefined || isPermanent(error)) {
                return { kind: "failed", error };
            }
            await wait(delay);
            if (!isCurrent()) return { kind: "stale" };
        }
    }
}
