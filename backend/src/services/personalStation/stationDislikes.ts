/**
 * Finds disliked recordings. Read-only and always scoped to one listener.
 */
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { findDislikedProviderRows } from "../trackDislikes";
import { hasAnyKey, identityValues, trackKey } from "./recordingIdentity";
import type { StationCandidate } from "./stationTypes";

/** Reads behind the exact check. */
export interface DislikeReaders {
    /** Signals by track id: positive is a like, negative a dislike. */
    loadScores: (
        userId: string,
        trackIds: string[],
    ) => Promise<Map<string, number>>;
    findProviderRows: typeof findDislikedProviderRows;
}

const databaseReaders: DislikeReaders = {
    loadScores: buildTrackPreferenceScoreMapForUser,
    findProviderRows: findDislikedProviderRows,
};

/**
 * Drop every recording that has a disliked copy on any source. The candidates
 * need their complete identities, so that a removed or hidden copy counts too.
 */
export async function withoutDisliked(
    userId: string,
    candidates: readonly StationCandidate[],
    { loadScores, findProviderRows }: DislikeReaders = databaseReaders,
): Promise<StationCandidate[]> {
    const keys = candidates.flatMap((candidate) => candidate.keys);
    const [scores, rows] = await Promise.all([
        loadScores(userId, identityValues(keys, "track")),
        findProviderRows(userId, {
            tidalIds: identityValues(keys, "tidal"),
            youtubeIds: identityValues(keys, "youtube"),
        }),
    ]);
    const disliked = new Set([
        ...[...scores].flatMap(([id, score]) =>
            score < 0 ? [trackKey(id)] : [],
        ),
        ...rows.tidalIds.map((id) => `tidal:${id}`),
        ...rows.youtubeIds.map((id) => `youtube:${id}`),
    ]);
    return candidates.filter((candidate) => !hasAnyKey(candidate, disliked));
}
