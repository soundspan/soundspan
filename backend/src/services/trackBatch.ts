/**
 * Backend track processing owns ordered, bounded workers for playlist imports
 * and Soulseek transfers. Callers own provider I/O and per-item recovery.
 * This module has no transport or database dependencies.
 */

// Match the largest accepted MusicBrainz release (100 media × 1,000 tracks)
// and the system-settings ceiling for simultaneous Soulseek downloads.
const MAX_ITEMS = 100_000;
const MAX_WORKERS = 10;

/** Maximum concurrent searches per track batch. */
export const MAX_SEARCH_WORKERS_CEILING = 64;

function validateTrackCount(items: readonly unknown[]): void {
    if (!Array.isArray(items) || items.length > MAX_ITEMS) {
        throw new RangeError("Track batch exceeds 100,000 items");
    }
}

/** Check the batch before expensive preparation or a caller's first write. */
export function validateTrackBatch(
    items: readonly unknown[],
    concurrency: number,
): void {
    validateTrackCount(items);
    if (
        !Number.isSafeInteger(concurrency) ||
        concurrency < 1 ||
        concurrency > MAX_WORKERS
    ) {
        throw new RangeError(
            "Track concurrency must be an integer from 1 to 10",
        );
    }
}

/**
 * Reuse a fixed set of workers. Stop admission on cancellation or an unexpected
 * rejection, then wait for admitted workers before returning the failure.
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
    { signal }: { signal?: AbortSignal } = {},
): Promise<R[]> {
    signal?.throwIfAborted();
    validateTrackBatch(items, concurrency);
    return runWorkers(items, concurrency, worker, signal);
}

/** Keep ordered album searches bounded independently of transfer settings. */
export async function mapTrackSearches<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
    signal: AbortSignal,
): Promise<R[]> {
    signal.throwIfAborted();
    validateTrackCount(items);
    if (
        !Number.isSafeInteger(concurrency) ||
        concurrency < 1 ||
        concurrency > MAX_SEARCH_WORKERS_CEILING
    ) {
        throw new RangeError(
            `Search concurrency must be an integer from 1 to ${MAX_SEARCH_WORKERS_CEILING}`,
        );
    }
    return runWorkers(items, concurrency, worker, signal);
}

async function runWorkers<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
    signal?: AbortSignal,
): Promise<R[]> {
    const count = items.length;
    const results = new Array<R>(count);
    let cursor = 0;
    let failure: { cause: unknown } | undefined;
    async function runWorker(): Promise<void> {
        for (let step = 0; step < MAX_ITEMS; step++) {
            if (signal?.aborted || failure || cursor >= count) return;
            const index = cursor++;
            try {
                results[index] = await worker(items[index], index);
            } catch (cause) {
                failure ??= { cause };
                return;
            }
        }
    }

    const length = Math.min(count, concurrency);
    await Promise.all(Array.from({ length }, runWorker));
    if (failure) throw failure.cause;
    signal?.throwIfAborted();
    return results;
}
