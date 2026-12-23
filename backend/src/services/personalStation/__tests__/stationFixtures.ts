/** Deterministic candidates for the station suites. */
import { createSeededRng } from "../../artistSlotAllocation";
import type { StationCandidate, StationSelectionInput } from "../stationTypes";

export const NOW = Date.UTC(2026, 0, 10, 12);
export const HOUR = 60 * 60 * 1000;

/** One candidate with overridable fields. */
export function song(
    id: string,
    fields: Partial<StationCandidate> = {},
): StationCandidate {
    return {
        id,
        keys: [`track:${id}`],
        artistKey: `artist-${id}`,
        source: "local",
        lane: "fresh",
        energy: 0.5,
        ...fields,
    };
}

/** `count` candidates named `<prefix>0`, `<prefix>1` and so on. */
export const songs = (
    prefix: string,
    count: number,
    fields: Partial<StationCandidate> = {},
): StationCandidate[] =>
    Array.from({ length: count }, (_, index) =>
        song(`${prefix}${index}`, fields),
    );

/** Selection input with neutral defaults and a seeded random source. */
export function selection(
    fields: Partial<StationSelectionInput>,
    seed = 1,
): StationSelectionInput {
    return {
        candidates: [],
        tuning: { familiarity: 50, energy: null, sources: "LIBRARY" },
        limit: 10,
        recentArtists: [],
        history: { served: [], plays: [] },
        now: NOW,
        rng: createSeededRng(seed),
        ...fields,
    };
}

/** A play of `id` that happened `hoursAgo`. */
export const played = (id: string, hoursAgo: number) => ({
    keys: [`track:${id}`],
    playedAt: NOW - hoursAgo * HOUR,
});
