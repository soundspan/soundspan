/**
 * Replays a week of listening through one policy on fixed catalogs. The clock,
 * the catalog and the random source are fixed, so the report never changes.
 */
import { createSeededRng, sampleUniform } from "../../artistSlotAllocation";
import {
    STATION_POOL_LIMIT,
    type StationCandidate,
    type StationSelection,
    type StationSelectionInput,
    type StationTuning,
} from "../stationTypes";
import { HOUR, NOW, song } from "./stationFixtures";

const BATCH = 10;
const TRACKS_PER_DAY = 100;
const DAYS = 7;
const TRACK_MS = 4 * 60 * 1000;
const DAY_MS = 24 * HOUR;
const QUEUE_REPORT = 200;

interface CatalogShape {
    artists: number;
    songsPerArtist: number;
    /** Every n-th song is familiar. */
    familiarEvery: number;
    analyzed: boolean;
}

function buildCatalog(shape: CatalogShape): StationCandidate[] {
    const rng = createSeededRng(7);
    return Array.from(
        { length: shape.artists * shape.songsPerArtist },
        (_, index) =>
            song(`s${index}`, {
                artistKey: `artist-${index % shape.artists}`,
                lane: index % shape.familiarEvery === 0 ? "familiar" : "fresh",
                energy: shape.analyzed ? rng() : null,
            }),
    );
}

/** The fixed catalogs of the evaluation. */
export const REPLAY_CATALOGS = {
    sparse: buildCatalog({
        artists: 40,
        songsPerArtist: 5,
        familiarEvery: 12,
        analyzed: true,
    }),
    eclectic: buildCatalog({
        artists: 250,
        songsPerArtist: 6,
        familiarEvery: 5,
        analyzed: true,
    }),
    tiny: buildCatalog({
        artists: 3,
        songsPerArtist: 5,
        familiarEvery: 3,
        analyzed: true,
    }),
    unanalyzed: buildCatalog({
        artists: 100,
        songsPerArtist: 8,
        familiarEvery: 5,
        analyzed: false,
    }),
} satisfies Record<string, StationCandidate[]>;

type Policy = (input: StationSelectionInput) => StationSelection;
interface Heard {
    track: StationCandidate;
    at: number;
}

/** Measured quality of one policy on one catalog. */
export interface ReplayReport {
    /** Share of plays that repeat a song from the 24 hours before. */
    repeats1d: number;
    /** Share of plays that repeat a song from the week. */
    repeats7d: number;
    /** Share of the catalog's artists heard on the first day. */
    artistCoverage1d: number;
    /** Share of requested places filled from the playable catalog. */
    playableShare: number;
    /** Largest share of one artist in any stretch of 30 songs. */
    artistPeak: number;
}

function repeatShare(heard: readonly Heard[], windowMs: number): number {
    const last = new Map<string, number>();
    let repeats = 0;
    for (const { track, at } of heard) {
        const before = last.get(track.id);
        if (before !== undefined && at - before < windowMs) repeats += 1;
        last.set(track.id, at);
    }
    return repeats / heard.length;
}

function artistPeak(heard: readonly Heard[]): number {
    const stretch = 30;
    let peak = 0;
    for (let end = stretch; end <= heard.length; end += 1) {
        const counts = new Map<string, number>();
        for (const { track } of heard.slice(end - stretch, end)) {
            counts.set(track.artistKey, (counts.get(track.artistKey) ?? 0) + 1);
        }
        peak = Math.max(peak, ...counts.values());
    }
    return peak / stretch;
}

const artistsIn = (tracks: readonly StationCandidate[]) =>
    new Set(tracks.map((track) => track.artistKey)).size;

function report(
    catalog: readonly StationCandidate[],
    heard: readonly Heard[],
): ReplayReport {
    const firstDay = heard.filter(({ at }) => at < NOW + DAY_MS);
    return {
        repeats1d: repeatShare(heard, DAY_MS),
        repeats7d: repeatShare(heard, DAYS * DAY_MS),
        artistCoverage1d:
            artistsIn(firstDay.map(({ track }) => track)) / artistsIn(catalog),
        playableShare: heard.length / (DAYS * TRACKS_PER_DAY),
        artistPeak: artistPeak(heard),
    };
}

/** Listen to 100 songs a day for a week and measure what the policy served. */
export function replayWeek(
    policy: Policy,
    catalog: readonly StationCandidate[],
    tuning: StationTuning,
    seed = 11,
): ReplayReport {
    const rng = createSeededRng(seed);
    const heard: Heard[] = [];
    for (let batch = 0; batch < (DAYS * TRACKS_PER_DAY) / BATCH; batch += 1) {
        const day = Math.floor((batch * BATCH) / TRACKS_PER_DAY);
        const slot = (batch * BATCH) % TRACKS_PER_DAY;
        const now = NOW + day * DAY_MS + slot * TRACK_MS;
        const { tracks } = policy({
            candidates: sampleUniform([...catalog], STATION_POOL_LIMIT, rng),
            tuning,
            limit: BATCH,
            recentArtists: heard.slice(-50).map(({ track }) => track.artistKey),
            history: {
                served: heard
                    .slice(-QUEUE_REPORT)
                    .map(({ track }) => track.keys),
                plays: heard
                    .filter(({ at }) => at >= now - DAY_MS)
                    .map(({ track, at }) => ({
                        keys: track.keys,
                        playedAt: at,
                    }))
                    .reverse(),
            },
            now,
            rng,
        });
        heard.push(
            ...tracks.map((track, index) => ({
                track,
                at: now + index * TRACK_MS,
            })),
        );
    }
    return report(catalog, heard);
}
