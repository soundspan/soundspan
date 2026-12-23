/**
 * Finds disliked recordings. Read-only and always scoped to one listener.
 */
import { prisma } from "../../utils/db";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { TRACK_DISLIKE_ENTITY_TYPE } from "../trackPreference";
import { hasAnyKey, identityValues, trackKey } from "./recordingIdentity";
import type { StationCandidate } from "./stationTypes";

/** Newest dislikes that the pool queries leave out before the exact check. */
const MAX_PREFILTERED_DISLIKES = 5_000;

/** Ids among `trackIds` whose latest signal is a dislike. */
async function dislikedAmong(
    userId: string,
    trackIds: string[],
): Promise<Set<string>> {
    const scores = await buildTrackPreferenceScoreMapForUser(userId, trackIds);
    return new Set(
        [...scores].flatMap(([id, score]) => (score < 0 ? [id] : [])),
    );
}

/**
 * The newest disliked track ids. Pool queries leave them out so that disliked
 * tracks do not use up a page. {@link withoutDisliked} makes the exact check.
 */
export async function loadDislikedTrackIds(userId: string): Promise<string[]> {
    const rows = await prisma.dislikedEntity.findMany({
        where: { userId, entityType: TRACK_DISLIKE_ENTITY_TYPE },
        orderBy: [{ dislikedAt: "desc" }, { id: "asc" }],
        take: MAX_PREFILTERED_DISLIKES,
        select: { entityId: true },
    });
    const ids = rows.map((row) => row.entityId);
    return [...(await dislikedAmong(userId, ids))];
}

/**
 * Drop every recording that has a disliked copy. The candidates need their
 * complete identities, so that a removed or hidden copy counts too.
 */
export async function withoutDisliked(
    userId: string,
    candidates: readonly StationCandidate[],
): Promise<StationCandidate[]> {
    const trackIds = identityValues(
        candidates.flatMap(({ keys }) => keys),
        "track",
    );
    const disliked = await dislikedAmong(userId, trackIds);
    const dislikedKeys = new Set([...disliked].map(trackKey));
    return candidates.filter(
        (candidate) => !hasAnyKey(candidate, dislikedKeys),
    );
}
