/** Pure steps between database rows and rankable station candidates. */
import { normalizeArtistName } from "../../utils/artistNormalization";
import {
    calculateEnhancedArousal,
    hasReliableEnhanced,
} from "../radioVibeEngine";
import { groupByRecording, hasAnyKey } from "./recordingIdentity";
import type { StationCandidate, StationTrackSource } from "./stationTypes";

/** Analysis columns that describe the energy of a track. */
export interface StationAnalysisRow {
    energy: number | null;
    arousal: number | null;
    bpm: number | null;
    moodAggressive: number | null;
    moodParty: number | null;
    moodRelaxed: number | null;
    moodAcoustic: number | null;
    analysisMode: string | null;
    analysisVersion: string | null;
}

/** Best stored energy value, or null when the track has no analysis. */
export function resolveStationEnergy(row: StationAnalysisRow): number | null {
    return hasReliableEnhanced(row.analysisMode, row.analysisVersion)
        ? calculateEnhancedArousal(row)
        : (row.arousal ?? row.energy);
}

/** Artist identity that joins local, peer and provider rows of one artist. */
export function stationArtistKey(name: string): string {
    return normalizeArtistName(name);
}

/** The copy that plays when a recording has several. */
const SOURCE_RANK: Record<StationTrackSource, number> = {
    local: 0,
    peer: 1,
    tidal: 2,
    youtube: 3,
};

function mergeCopies(copies: readonly StationCandidate[]): StationCandidate {
    const best = copies.reduce((kept, copy) =>
        SOURCE_RANK[copy.source] < SOURCE_RANK[kept.source] ? copy : kept,
    );
    return {
        ...best,
        keys: [...new Set(copies.flatMap((copy) => copy.keys))],
        // A liked copy makes the recording familiar, whichever copy plays.
        lane: copies.some((copy) => copy.lane === "familiar")
            ? "familiar"
            : "fresh",
    };
}

/** Candidates with one entry per recording. */
export interface MergedCandidates {
    candidates: StationCandidate[];
    /** Ids of the extra copies that were left out. */
    suppressedIds: string[];
}

/** Keep one copy of each recording: local first, then peers, then providers. */
export function mergeRecordings(
    candidates: readonly StationCandidate[],
): MergedCandidates {
    const merged = groupByRecording(candidates).map(mergeCopies);
    const kept = new Set(merged.map(({ id }) => id));
    return {
        candidates: merged,
        suppressedIds: candidates
            .map(({ id }) => id)
            .filter((id) => !kept.has(id)),
    };
}

/** Candidates split by whether any copy of the recording is disliked. */
export function splitDisliked(
    candidates: readonly StationCandidate[],
    dislikedKeys: ReadonlySet<string>,
): { allowed: StationCandidate[]; disliked: StationCandidate[] } {
    const isDisliked = (candidate: StationCandidate) =>
        hasAnyKey(candidate, dislikedKeys);
    return {
        allowed: candidates.filter((candidate) => !isDisliked(candidate)),
        disliked: candidates.filter(isDisliked),
    };
}
