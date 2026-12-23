/**
 * The diverse random station. It ignores tuning and serves when the ranker
 * fails. Evaluation compares the ranker with it on the same candidates.
 */
import {
    allocateTracksWithArtistWeighting,
    sampleUniform,
} from "../artistSlotAllocation";
import { hasAnyKey } from "./recordingIdentity";
import type { StationSelection, StationSelectionInput } from "./stationTypes";

/** Select a random batch, balanced by artist, that avoids recent recordings. */
export function selectBaselineTracks(
    input: StationSelectionInput,
): StationSelection {
    const { candidates, history, limit, rng } = input;
    const recent = new Set([
        ...history.served.flat(),
        ...history.plays.flatMap((play) => play.keys),
    ]);
    const unheard = candidates.filter((track) => !hasAnyKey(track, recent));
    const picks = allocateTracksWithArtistWeighting(
        unheard,
        (track) => track.artistKey,
        { targetCount: limit, rng },
    );
    if (picks.length >= limit) return { tracks: picks, relaxation: "strict" };
    const taken = new Set(picks.map((track) => track.id));
    const spare = unheard.filter((track) => !taken.has(track.id));
    const heard = candidates.filter((track) => hasAnyKey(track, recent));
    const open = limit - picks.length;
    const rest = [
        ...sampleUniform(spare, open, rng),
        ...sampleUniform(heard, open, rng),
    ];
    return {
        tracks: [...picks, ...rest.slice(0, open)],
        relaxation: spare.length >= open ? "artist_cap" : "repeats",
    };
}
