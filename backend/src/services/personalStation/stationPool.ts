/**
 * Builds the candidate pool of one refill. The pool holds at most
 * {@link STATION_POOL_LIMIT} playable candidates. Only candidates that the
 * strict level may use count as enough: an offline peer, a dislike or a served
 * song never hides a shortage.
 */
import { logger as rootLogger } from "../../utils/logger";
import { hasAnyKey } from "./recordingIdentity";
import {
    createRecordingResolver,
    type RecordingResolver,
} from "./recordingLinks";
import { mergeRecordings } from "./stationCandidates";
import { withoutDisliked } from "./stationDislikes";
import {
    loadLeastPlayedLane,
    loadLikedLane,
    loadMostPlayedLane,
    loadRecentLane,
    loadTasteLane,
    loadUnplayedLane,
    randomTrackPages,
    type StationScope,
} from "./stationLibrary";
import { loadProviderLane, type ProviderLane } from "./stationProviders";
import {
    STATION_POOL_LIMIT,
    type StationCandidate,
    type StationHistory,
} from "./stationTypes";

const logger = rootLogger.child("PersonalStation");

/** Most candidates each lane adds. The sum stays within the pool limit. */
const LANE_SIZE = {
    liked: 70,
    mostPlayed: 50,
    recent: 50,
    taste: 50,
    providers: 50,
    unplayed: 90,
    leastPlayed: 40,
} as const;
/** Usable candidates wanted for each requested track. */
const POOL_DEPTH = 4;
const FALLBACK_PAGE_SIZE = 100;
const FALLBACK_MAX_PAGES = 5;

/** Optional candidate reads that can fail without stopping the station. */
export type StationOptionalSource = "taste" | "providers";

/** Inputs for {@link buildStationPool}. */
export interface StationPoolInput {
    scope: StationScope;
    history: StationHistory;
    limit: number;
    rng: () => number;
    onSourceFailure: (source: StationOptionalSource) => void;
}

/** Candidates and the payloads of provider songs. */
export interface StationPool {
    candidates: StationCandidate[];
    payloads: ProviderLane["payloads"];
    /** Copies left out because another copy of the recording stayed. */
    suppressedIds: Set<string>;
    recordings: RecordingResolver;
}

/** Reads behind the pool. Each lane returns at most the requested size. */
export interface StationPoolReaders {
    liked: typeof loadLikedLane;
    mostPlayed: typeof loadMostPlayedLane;
    recent: typeof loadRecentLane;
    taste: typeof loadTasteLane;
    unplayed: typeof loadUnplayedLane;
    leastPlayed: typeof loadLeastPlayedLane;
    providers: typeof loadProviderLane;
    randomPages: typeof randomTrackPages;
    createResolver: () => RecordingResolver;
    withoutDisliked: (
        userId: string,
        candidates: readonly StationCandidate[],
    ) => Promise<StationCandidate[]>;
}

const databaseReaders: StationPoolReaders = {
    liked: loadLikedLane,
    mostPlayed: loadMostPlayedLane,
    recent: loadRecentLane,
    taste: loadTasteLane,
    unplayed: loadUnplayedLane,
    leastPlayed: loadLeastPlayedLane,
    providers: loadProviderLane,
    randomPages: randomTrackPages,
    createResolver: createRecordingResolver,
    withoutDisliked,
};

async function orWhenFailed<T>(
    source: StationOptionalSource,
    read: Promise<T>,
    fallback: T,
    { onSourceFailure }: StationPoolInput,
): Promise<T> {
    try {
        return await read;
    } catch (error) {
        logger.warn("Station source failed", { source, error });
        onSourceFailure(source);
        return fallback;
    }
}

function loadProviders(
    input: StationPoolInput,
    readers: StationPoolReaders,
    recentKeys: ReadonlySet<string>,
): Promise<ProviderLane> {
    const none: ProviderLane = { candidates: [], payloads: new Map() };
    const { scope, rng } = input;
    if (scope.sources !== "ALL") return Promise.resolve(none);
    return orWhenFailed(
        "providers",
        readers.providers(scope.userId, recentKeys, LANE_SIZE.providers, rng),
        none,
        input,
    );
}

async function loadLibraryLanes(
    input: StationPoolInput,
    readers: StationPoolReaders,
): Promise<StationCandidate[]> {
    const { scope, rng } = input;
    const lanes = await Promise.all([
        readers.liked(scope, LANE_SIZE.liked, rng),
        readers.mostPlayed(scope, LANE_SIZE.mostPlayed),
        readers.recent(scope, LANE_SIZE.recent),
        orWhenFailed("taste", readers.taste(scope, LANE_SIZE.taste), [], input),
        readers.unplayed(scope, LANE_SIZE.unplayed, rng),
        readers.leastPlayed(scope, LANE_SIZE.leastPlayed),
    ]);
    return lanes.flat();
}

/** Merge new rows into the pool and drop every disliked recording. */
async function admit(
    userId: string,
    readers: StationPoolReaders,
    pool: StationPool,
    rows: readonly StationCandidate[],
): Promise<StationPool> {
    const { candidates, suppressedIds } = mergeRecordings(
        await pool.recordings.resolve([...pool.candidates, ...rows]),
    );
    const allowed = await readers.withoutDisliked(userId, candidates);
    return {
        ...pool,
        candidates: allowed.slice(0, STATION_POOL_LIMIT),
        suppressedIds: new Set([...pool.suppressedIds, ...suppressedIds]),
    };
}

interface TopUp {
    where: StationScope["open"];
    maxPages: number;
    isEnough: (pool: StationPool) => boolean;
}

/** Add random library pages until the pool is good enough or nothing is left. */
async function topUp(
    input: StationPoolInput,
    readers: StationPoolReaders,
    start: StationPool,
    { where, maxPages, isEnough }: TopUp,
): Promise<StationPool> {
    let pool = start;
    if (isEnough(pool)) return pool;
    const pages = readers.randomPages(
        where,
        { size: FALLBACK_PAGE_SIZE, maxPages, lane: "fresh" },
        input.rng,
    );
    for await (const rows of pages) {
        pool = await admit(input.scope.userId, readers, pool, rows);
        if (isEnough(pool)) break;
    }
    return pool;
}

/** Load, merge and top up the candidates of one refill. */
export async function buildStationPool(
    input: StationPoolInput,
    readers: StationPoolReaders = databaseReaders,
): Promise<StationPool> {
    const { scope, history, limit } = input;
    const recentKeys = new Set([
        ...history.served.flat(),
        ...history.plays.flatMap((play) => play.keys),
    ]);
    const usable = (pool: StationPool) =>
        pool.candidates.filter((track) => !hasAnyKey(track, recentKeys)).length;
    const [library, providers] = await Promise.all([
        loadLibraryLanes(input, readers),
        loadProviders(input, readers, recentKeys),
    ]);
    const lanes = await admit(
        scope.userId,
        readers,
        {
            candidates: [],
            payloads: providers.payloads,
            suppressedIds: new Set(),
            recordings: readers.createResolver(),
        },
        [...library, ...providers.candidates],
    );
    const fresh = await topUp(input, readers, lanes, {
        where: scope.open,
        maxPages: FALLBACK_MAX_PAGES,
        isEnough: (pool) => usable(pool) >= limit * POOL_DEPTH,
    });
    // Too few usable tracks: add recent ones, so that a small library repeats
    // after the longest possible gap.
    if (usable(fresh) >= limit) return fresh;
    return topUp(input, readers, fresh, {
        where: scope.allowed,
        maxPages: FALLBACK_MAX_PAGES,
        isEnough: (pool) => pool.candidates.length >= STATION_POOL_LIMIT,
    });
}
