import PQueue from "p-queue";
import type { SearchTrackResult } from "../soulseek";
import { mapTrackSearches, MAX_SEARCH_WORKERS_CEILING } from "../trackBatch";
import type { AlbumBatchSearch, AlbumBatchTrack } from "./albumFolderDownload";
import { waitForSoulseek } from "./slskSession";

// Keep background albums out of the interactive search queue. One process
// owns this queue across all simultaneous acquisition and library batches.
const MAX_SEARCH_WORKERS = MAX_SEARCH_WORKERS_CEILING;
const MAX_WAITING = 2_000;
const searches = new PQueue({ concurrency: MAX_SEARCH_WORKERS });
// Two 45-second collections, two 10-second logins and 10 seconds of overhead.
const SEARCH_BUDGET_MS = 120_000;
const QUEUE_BUDGET_MS =
    Math.ceil(MAX_WAITING / MAX_SEARCH_WORKERS) * SEARCH_BUDGET_MS;

type Search = (
    track: AlbumBatchTrack,
    signal: AbortSignal,
) => Promise<SearchTrackResult>;
type BatchOptions = Readonly<{ search: Search; signal: AbortSignal }>;

class SearchDeadline extends Error {
    constructor(readonly phase: "capacity" | "timeout") {
        super(
            phase === "capacity"
                ? "Soulseek search queue timed out"
                : "Soulseek search timed out",
        );
    }
}

function failedSearch(
    track: AlbumBatchTrack,
    searchError: string,
    searchFailure?: AlbumBatchSearch["searchFailure"],
): AlbumBatchSearch {
    return {
        track,
        result: { found: false, bestMatch: null, allMatches: [] },
        searchError,
        searchFailure,
    };
}

async function scheduleSearch(
    track: AlbumBatchTrack,
    { search, signal: parent }: BatchOptions,
): Promise<SearchTrackResult> {
    const pending = new AbortController();
    const timeout = new AbortController();
    const signal = AbortSignal.any([parent, timeout.signal]);
    const dequeue = () => pending.abort(signal.reason);
    signal.addEventListener("abort", dequeue, { once: true });
    let timer = setTimeout(
        () => timeout.abort(new SearchDeadline("capacity")),
        QUEUE_BUDGET_MS,
    );

    async function run() {
        // PQueue releases its slot on abort. Disconnect the waiting signal
        // before starting the SDK, which cannot cancel an active search.
        signal.removeEventListener("abort", dequeue);
        signal.throwIfAborted();
        clearTimeout(timer);
        timer = setTimeout(
            () => timeout.abort(new SearchDeadline("timeout")),
            SEARCH_BUDGET_MS,
        );
        return search(track, signal);
    }

    try {
        return await waitForSoulseek(signal, () =>
            searches.add(run, { signal: pending.signal }),
        );
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", dequeue);
    }
}

async function searchTrack(
    track: AlbumBatchTrack,
    options: BatchOptions,
): Promise<AlbumBatchSearch> {
    options.signal.throwIfAborted();
    if (searches.size >= MAX_WAITING)
        return failedSearch(track, "Soulseek search queue is full", "capacity");
    try {
        const result = await scheduleSearch(track, options);
        return { track, result };
    } catch (error) {
        options.signal.throwIfAborted();
        if (error instanceof SearchDeadline)
            return failedSearch(track, error.message, error.phase);
        return failedSearch(track, "Soulseek search failed");
    }
}

/** Search in request order with bounded admission and per-track failure reporting. */
export function searchAlbumBatch(
    tracks: readonly AlbumBatchTrack[],
    options: BatchOptions,
): Promise<AlbumBatchSearch[]> {
    return mapTrackSearches(
        tracks,
        MAX_SEARCH_WORKERS,
        (track) => searchTrack(track, options),
        options.signal,
    );
}
