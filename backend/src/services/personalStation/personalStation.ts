/**
 * Serves the next batch of a listener's personal station. The player keeps the
 * session. The server only needs the recent queue, so any backend can answer.
 */
import {
    recordStationDuplicates,
    recordStationRefill,
    recordStationSourceFailure,
} from "../../metrics";
import { loadPlayableTracks } from "../listenerTaste/tastePreview";
import { stationArtistKey } from "./stationCandidates";
import { loadDislikedTrackIds } from "./stationDislikes";
import { loadStationHistory, type StationTrackRef } from "./stationHistory";
import { createStationScope } from "./stationLibrary";
import { rankWithFallback } from "./stationPolicy";
import { buildStationPool, type StationPool } from "./stationPool";
import { STATION_RECENT_WINDOW_MS } from "./stationRanker";
import { loadStationTuning } from "./stationSettings";
import type {
    StationRelaxation,
    StationSelection,
    StationSourceMode,
} from "./stationTypes";

/** One refill request of the player. */
export interface StationRequest {
    limit: number;
    /** Queue items in play order, newest last. */
    recentTracks: StationTrackRef[];
    /** Artist names in play order, newest last. */
    recentArtists: string[];
}

/** One batch in play order. */
export interface StationBatch {
    tracks: object[];
    relaxation: StationRelaxation;
    /** True when no eligible track is left. */
    exhausted: boolean;
    /** Source setting that selected this batch. */
    sources: StationSourceMode;
}

/** A source failed and nothing else can play. Trying again can help. */
export class StationSourcesUnavailableError extends Error {
    constructor() {
        super("Station sources are unavailable");
        this.name = "StationSourcesUnavailableError";
    }
}

/** Clock and random source, replaceable in tests. */
export interface StationRuntime {
    now: () => number;
    rng: () => number;
}

const systemRuntime: StationRuntime = { now: Date.now, rng: Math.random };

async function loadPool(
    userId: string,
    request: StationRequest,
    runtime: { now: number; rng: () => number },
) {
    const [tuning, dislikedIds, history] = await Promise.all([
        loadStationTuning(userId),
        loadDislikedTrackIds(userId),
        loadStationHistory(userId, request.recentTracks, runtime.now),
    ]);
    const failedSources = new Set<string>();
    const pool = await buildStationPool({
        scope: createStationScope({
            userId,
            sources: tuning.sources,
            dislikedIds,
            servedIds: request.recentTracks
                .filter((ref) => ref.source === "library")
                .map((ref) => ref.id),
            playedSince: new Date(runtime.now - STATION_RECENT_WINDOW_MS),
        }),
        history,
        limit: request.limit,
        rng: runtime.rng,
        onSourceFailure: (source) => {
            failedSources.add(source);
            recordStationSourceFailure(source);
        },
    });
    return { tuning, history, pool, hasFailure: failedSources.size > 0 };
}

/** Turn selected candidates into player tracks, in play order. */
async function toPlayerTracks(
    selection: StationSelection,
    { payloads }: StationPool,
): Promise<object[]> {
    const libraryIds = selection.tracks.flatMap((track) =>
        payloads.has(track.id) ? [] : [track.id],
    );
    const library = await loadPlayableTracks([...new Set(libraryIds)]);
    const byId = new Map<string, object>([
        ...payloads,
        ...library.map((track) => [track.id, track] as const),
    ]);
    return selection.tracks.flatMap((track) => byId.get(track.id) ?? []);
}

async function selectBatch(
    userId: string,
    request: StationRequest,
    runtime: StationRuntime,
) {
    const now = runtime.now();
    const { rng } = runtime;
    const { tuning, history, pool, hasFailure } = await loadPool(
        userId,
        request,
        { now, rng },
    );
    recordStationDuplicates(pool.suppressedIds.size);
    const selection = rankWithFallback({
        candidates: pool.candidates,
        tuning,
        limit: request.limit,
        recentArtists: request.recentArtists.map(stationArtistKey),
        history,
        now,
        rng,
    });
    const tracks = await toPlayerTracks(selection, pool);
    if (tracks.length === 0 && hasFailure) {
        throw new StationSourcesUnavailableError();
    }
    const { relaxation, outcome } = selection;
    return { tracks, relaxation, outcome, sources: tuning.sources };
}

/** Select, load and measure the next batch for one listener. */
export async function nextStationTracks(
    userId: string,
    request: StationRequest,
    runtime: StationRuntime = systemRuntime,
): Promise<StationBatch> {
    const startedAt = performance.now();
    const seconds = () => (performance.now() - startedAt) / 1000;
    try {
        const { tracks, relaxation, outcome, sources } = await selectBatch(
            userId,
            request,
            runtime,
        );
        const exhausted = tracks.length === 0;
        recordStationRefill(
            exhausted ? "exhausted" : outcome,
            relaxation,
            seconds(),
        );
        return { tracks, relaxation, exhausted, sources };
    } catch (error) {
        recordStationRefill("failed", "none", seconds());
        throw error;
    }
}
