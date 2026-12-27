/** Radio queues that one filter over the library fills: liked, mood and all. */
import { prisma } from "../utils/db";
import { moodPoolWhere } from "../utils/libraryRadioPredicates";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { loadRadioIdCandidatePool } from "./libraryRadioCache";
import {
    pickTracks,
    rejectRadio,
    type RadioPicks,
    type RadioQueueInput,
    type RadioRejection,
} from "./libraryRadioQueue";
import { sampleRadioPoolIds } from "./libraryRadioRandomSample";

/** The listener's liked songs, newest like first. */
export async function buildLikedQueue({
    limit,
    userId,
}: RadioQueueInput): Promise<RadioPicks | RadioRejection> {
    if (!userId) {
        return rejectRadio(401, "Authentication required for liked radio");
    }
    const likedTracks = await prisma.likedTrack.findMany({
        where: {
            userId,
            track: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
        },
        select: { trackId: true },
        orderBy: { likedAt: "desc" },
        take: limit,
    });
    logger.debug(
        `[Radio:liked] Loaded ${likedTracks.length} liked tracks for user ${userId}`,
    );
    return pickTracks(likedTracks.map((entry) => entry.trackId));
}

/** Songs whose audio analysis or Last.fm tags match a mood. */
export async function buildMoodQueue({
    value,
    limit,
}: RadioQueueInput): Promise<RadioPicks> {
    const mood = (value || "").toLowerCase();
    return pickTracks(
        await loadRadioIdCandidatePool(`mood:${mood}:${limit}`, () =>
            sampleRadioPoolIds(prisma, limit * 4, moodPoolWhere(mood)),
        ),
    );
}

/** Random songs from the whole library. */
export async function buildAllQueue({
    limit,
}: RadioQueueInput): Promise<RadioPicks> {
    return pickTracks(
        await loadRadioIdCandidatePool(`all:${limit}`, () =>
            sampleRadioPoolIds(prisma, limit * 4),
        ),
    );
}
