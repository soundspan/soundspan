/**
 * Builds the candidate pool of one refill. The pool holds at most
 * {@link STATION_POOL_LIMIT} playable candidates. Only candidates that the
 * strict level may use count as enough: an offline peer, a dislike or a served
 * song never hides a shortage.
 */
import { logger as rootLogger } from "../../utils/logger";
import { hasAnyKey } from "./recordingIdentity";
import { mergeRecordings, splitDisliked } from "./stationCandidates";
import { loadDislikedKeys } from "./stationDislikes";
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
    /** Identities of disliked recordings found so far. */
    dislikedKeys: Set<string>;
}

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
    recentKeys: ReadonlySet<string>,
): Promise<ProviderLane> {
    const none: ProviderLane = { candidates: [], payloads: new Map() };
    const { scope, rng } = input;
    if (scope.sources !== "ALL") return Promise.resolve(none);
    return orWhenFailed(
        "providers",
        loadProviderLane(scope.userId, recentKeys, LANE_SIZE.providers, rng),
        none,
        input,
    );
}

async function loadLibraryLanes(
    input: StationPoolInput,
): Promise<StationCandidate[]> {
    const { scope, rng } = input;
    const lanes = await Promise.all([
        loadLikedLane(scope, LANE_SIZE.liked, rng),
        loadMostPlayedLane(scope, LANE_SIZE.mostPlayed),
        loadRecentLane(scope, LANE_SIZE.recent),
        orWhenFailed("taste", loadTasteLane(scope, LANE_SIZE.taste), [], input),
        loadUnplayedLane(scope, LANE_SIZE.unplayed, rng),
        loadLeastPlayedLane(scope, LANE_SIZE.leastPlayed),
    ]);
    return lanes.flat();
}

/** Merge new rows into the pool and drop every disliked recording. */
async function admit(
    userId: string,
    pool: StationPool,
    rows: readonly StationCandidate[],
): Promise<StationPool> {
    const merged = mergeRecordings([...pool.candidates, ...rows]);
    const found = await loadDislikedKeys(userId, merged.candidates);
    const { allowed, disliked } = splitDisliked(
        merged.candidates,
        new Set([...pool.dislikedKeys, ...found]),
    );
    return {
        ...pool,
        candidates: allowed.slice(0, STATION_POOL_LIMIT),
        suppressedIds: new Set([
            ...pool.suppressedIds,
            ...merged.suppressedIds,
        ]),
        // Keep the links of dropped copies, so a later page cannot add another
        // copy of the same recording.
        dislikedKeys: new Set([
            ...pool.dislikedKeys,
            ...disliked.flatMap((track) => track.keys),
        ]),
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
    start: StationPool,
    { where, maxPages, isEnough }: TopUp,
): Promise<StationPool> {
    let pool = start;
    if (isEnough(pool)) return pool;
    const pages = randomTrackPages(
        where,
        { size: FALLBACK_PAGE_SIZE, maxPages, lane: "fresh" },
        input.rng,
    );
    for await (const rows of pages) {
        pool = await admit(input.scope.userId, pool, rows);
        if (isEnough(pool)) break;
    }
    return pool;
}

/** Load, merge and top up the candidates of one refill. */
export async function buildStationPool(
    input: StationPoolInput,
): Promise<StationPool> {
    const { scope, history, limit } = input;
    const recentKeys = new Set([
        ...history.served.flat(),
        ...history.plays.flatMap((play) => play.keys),
    ]);
    const usable = (pool: StationPool) =>
        pool.candidates.filter((track) => !hasAnyKey(track, recentKeys)).length;
    const [library, providers] = await Promise.all([
        loadLibraryLanes(input),
        loadProviders(input, recentKeys),
    ]);
    const lanes = await admit(
        scope.userId,
        {
            candidates: [],
            payloads: providers.payloads,
            suppressedIds: new Set(),
            dislikedKeys: new Set(),
        },
        [...library, ...providers.candidates],
    );
    const fresh = await topUp(input, lanes, {
        where: scope.open,
        maxPages: FALLBACK_MAX_PAGES,
        isEnough: (pool) => usable(pool) >= limit * POOL_DEPTH,
    });
    // Too few usable tracks: add recent ones, so that a small library repeats
    // after the longest possible gap.
    if (usable(fresh) >= limit) return fresh;
    return topUp(input, fresh, {
        where: scope.allowed,
        maxPages: FALLBACK_MAX_PAGES,
        isEnough: (pool) => pool.candidates.length >= STATION_POOL_LIMIT,
    });
}
