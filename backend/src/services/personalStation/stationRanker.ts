/**
 * Pure station ranking. The caller removes disliked and unplayable tracks
 * first, so no relaxation level can bring them back.
 */
import { separateArtists } from "../../utils/separateArtists";
import { applyArtistCap } from "../programmaticPlaylistArtistCap";
import { hasAnyKey } from "./recordingIdentity";
import type {
    StationCandidate,
    StationHistory,
    StationRelaxation,
    StationSelection,
    StationSelectionInput,
    StationTuning,
} from "./stationTypes";

const HOUR_MS = 60 * 60 * 1000;
/** Plays inside this window are left out at first. */
export const STATION_RECENT_WINDOW_MS = 24 * HOUR_MS;
/** The shorter window of the second level. */
export const STATION_SHORT_WINDOW_MS = 4 * HOUR_MS;
/** Tracks of one artist in a batch and the artist window before it. */
export const STATION_ARTIST_CAP = 2;
/** Tracks before the batch that count against the artist cap. */
export const STATION_ARTIST_WINDOW = 20;
/** Most recent tracks that never repeat while the pool allows it. */
const REPEAT_GAP = 20;
/**
 * Energy distance of a track without analysis. It ranks behind a good match
 * and ahead of a clear mismatch. The track never gets a made-up energy.
 */
const UNANALYZED_DISTANCE = 0.35;
/** Random spread, so equal tuning does not repeat one order. */
const JITTER = 0.2;

/** Tracks that one level may use. */
function levelFilter(
    history: StationHistory,
    playedSince: number,
): (candidate: StationCandidate) => boolean {
    const blocked = new Set([
        ...history.served.flat(),
        ...history.plays
            .filter((play) => play.playedAt >= playedSince)
            .flatMap((play) => play.keys),
    ]);
    return (candidate) => !hasAnyKey(candidate, blocked);
}

function energyDistance(
    candidate: StationCandidate,
    tuning: StationTuning,
): number {
    if (tuning.energy === null) return 0;
    if (candidate.energy === null) return UNANALYZED_DISTANCE;
    return Math.abs(candidate.energy - tuning.energy / 100);
}

/** Order candidates by energy fit with a small random spread. */
function sortByFit(
    candidates: readonly StationCandidate[],
    tuning: StationTuning,
    rng: () => number,
): StationCandidate[] {
    return candidates
        .map((candidate) => ({
            candidate,
            cost: energyDistance(candidate, tuning) + rng() * JITTER,
        }))
        .sort((a, b) => a.cost - b.cost)
        .map(({ candidate }) => candidate);
}

/**
 * Merge the two lanes so that every stretch holds the tuned share of familiar
 * songs. When one lane runs out, the other fills its places.
 */
function mixLanes(
    ordered: readonly StationCandidate[],
    familiarity: number,
    offset: number,
): StationCandidate[] {
    const familiar = ordered.filter(({ lane }) => lane === "familiar");
    const fresh = ordered.filter(({ lane }) => lane === "fresh");
    const mixed: StationCandidate[] = [];
    let due = offset;
    while (familiar.length > 0 && fresh.length > 0) {
        due += familiarity / 100;
        const lane = due >= 1 ? familiar : fresh;
        if (due >= 1) due -= 1;
        mixed.push(...lane.splice(0, 1));
    }
    return [...mixed, ...familiar, ...fresh];
}

interface FillContext {
    input: StationSelectionInput;
    ordered: StationCandidate[];
    offset: number;
}

/** Stand-ins that make earlier artists count against the cap of this batch. */
function precedingArtists(recentArtists: readonly string[]) {
    return recentArtists
        .slice(-STATION_ARTIST_WINDOW)
        .map((artistKey, index): StationCandidate => ({
            id: `preceding:${index}`,
            keys: [],
            artistKey,
            source: "local",
            lane: "familiar",
            energy: null,
        }));
}

/** Add tracks of one level under its artist cap. */
function fillFromLevel(
    { input, ordered, offset }: FillContext,
    picks: readonly StationCandidate[],
    level: { windowMs: number; relaxCap: boolean },
): StationCandidate[] {
    const allowed = levelFilter(input.history, input.now - level.windowMs);
    const taken = new Set(picks.map((pick) => pick.id));
    const available = ordered.filter(
        (candidate) => !taken.has(candidate.id) && allowed(candidate),
    );
    return applyArtistCap(
        mixLanes(available, input.tuning.familiarity, offset),
        {
            preserveInputOrder: true,
            targetCount: input.limit - picks.length,
            maxPerArtist: STATION_ARTIST_CAP,
            alreadySelected: [
                ...precedingArtists(input.recentArtists),
                ...picks,
            ],
            getArtistId: (track) => track.artistKey,
            fallback: {
                enabled: level.relaxCap,
                maxRelaxedPerArtist: Number.MAX_SAFE_INTEGER,
            },
        },
    );
}

/** How many different candidates were heard or picked after each one. */
function recencyRanks(
    { history }: StationSelectionInput,
    idByKey: ReadonlyMap<string, string>,
    picks: readonly StationCandidate[],
): Map<string, number> {
    const newestFirst = [
        ...picks.map((pick) => pick.keys).reverse(),
        ...[...history.served].reverse(),
        ...history.plays.map((play) => play.keys),
    ];
    const ranks = new Map<string, number>();
    for (const keys of newestFirst) {
        const match = keys.find((key) => idByKey.has(key));
        const id = match === undefined ? undefined : idByKey.get(match);
        if (id !== undefined && !ranks.has(id)) ranks.set(id, ranks.size);
    }
    return ranks;
}

/**
 * Candidates that may repeat now. The newest ones stay out, and the half that
 * was heard longest ago comes first.
 */
function repeatable(
    ordered: readonly StationCandidate[],
    ranks: ReadonlyMap<string, number>,
): StationCandidate[] {
    const gap = Math.min(REPEAT_GAP, Math.floor(ordered.length / 2));
    const rankOf = ({ id }: StationCandidate) =>
        ranks.get(id) ?? Number.MAX_SAFE_INTEGER;
    const rested = ordered.filter((candidate) => rankOf(candidate) >= gap);
    const middle = rested.map(rankOf).sort((a, b) => a - b)[
        Math.floor(rested.length / 2)
    ];
    return [
        ...rested.filter((candidate) => rankOf(candidate) >= middle),
        ...rested.filter((candidate) => rankOf(candidate) < middle),
    ];
}

/** Fill the batch with repeats. Each round adds at least one track. */
function fillWithRepeats(
    { input, ordered }: FillContext,
    picks: readonly StationCandidate[],
): StationCandidate[] {
    const filled = [...picks];
    const idByKey = new Map(
        ordered.flatMap(({ id, keys }) => keys.map((key) => [key, id])),
    );
    while (ordered.length > 0 && filled.length < input.limit) {
        const ranks = recencyRanks(input, idByKey, filled);
        filled.push(
            ...repeatable(ordered, ranks).slice(0, input.limit - filled.length),
        );
    }
    return filled;
}

const LEVELS = [
    {
        relaxation: "strict",
        windowMs: STATION_RECENT_WINDOW_MS,
        relaxCap: false,
    },
    {
        relaxation: "recent_plays",
        windowMs: STATION_SHORT_WINDOW_MS,
        relaxCap: false,
    },
    {
        relaxation: "artist_cap",
        windowMs: STATION_SHORT_WINDOW_MS,
        relaxCap: true,
    },
] as const satisfies {
    relaxation: StationRelaxation;
    windowMs: number;
    relaxCap: boolean;
}[];

/**
 * Select the next tracks. Each level only fills the places that the stricter
 * levels left open. An empty result means that no candidate is left at all.
 */
export function selectStationTracks(
    input: StationSelectionInput,
): StationSelection {
    const context: FillContext = {
        input,
        ordered: sortByFit(input.candidates, input.tuning, input.rng),
        offset: input.rng(),
    };
    let picks: StationCandidate[] = [];
    let relaxation: StationRelaxation = "strict";
    for (const level of LEVELS) {
        if (picks.length >= input.limit) break;
        const added = fillFromLevel(context, picks, level);
        if (added.length > 0) relaxation = level.relaxation;
        picks = [...picks, ...added];
    }
    const spaced = separateArtists(
        picks,
        (track) => track.artistKey || track.id,
        input.recentArtists.at(-1),
    );
    if (spaced.length >= input.limit) return { tracks: spaced, relaxation };
    return { tracks: fillWithRepeats(context, spaced), relaxation: "repeats" };
}
