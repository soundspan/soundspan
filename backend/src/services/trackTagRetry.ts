/** Prepares a song whose mood tag lookup failed for another attempt. */
import { prisma } from "../utils/db";
import { hasMoodTags } from "../utils/moodTagMarkers";
import { enrichmentFailureService } from "./enrichmentFailureService";

/**
 * Let the worker look the song up again. Returns false when there is nothing to
 * retry, because the song is gone or has tags.
 */
export async function resetFailedTrackTags(failure: {
    id: string;
    entityId: string;
}): Promise<boolean> {
    const track = await prisma.track.findUnique({
        where: { id: failure.entityId },
        select: { id: true, lastfmTags: true },
    });
    if (!track || hasMoodTags(track.lastfmTags)) {
        await enrichmentFailureService.resolveFailures([failure.id]);
        return false;
    }
    // The condition keeps tags that a lookup writes right now.
    const { count } = await prisma.track.updateMany({
        where: {
            id: failure.entityId,
            OR: [
                { lastfmTags: { equals: track.lastfmTags } },
                { lastfmTags: { equals: null } },
            ],
        },
        data: { lastfmTags: [] },
    });
    return count > 0;
}
