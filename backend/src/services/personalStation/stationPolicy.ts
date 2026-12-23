/** Chooses the policy that serves a batch: the ranker, or its safe fallback. */
import { logger as rootLogger } from "../../utils/logger";
import { selectBaselineTracks } from "./stationBaseline";
import { selectStationTracks } from "./stationRanker";
import type { StationSelection, StationSelectionInput } from "./stationTypes";

const logger = rootLogger.child("PersonalStation");

/** A batch and the policy that produced it. */
export type RankedSelection = StationSelection & {
    outcome: "served" | "baseline";
};

/** Rank the pool, or serve the diverse random station when ranking fails. */
export function rankWithFallback(
    input: StationSelectionInput,
    rank: typeof selectStationTracks = selectStationTracks,
): RankedSelection {
    try {
        return { ...rank(input), outcome: "served" };
    } catch (error) {
        logger.error("Station ranking failed, serving the baseline", { error });
        return { ...selectBaselineTracks(input), outcome: "baseline" };
    }
}
