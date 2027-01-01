/** Looks up the mood tags of one song at Last.fm and stores the outcome. */
import type { Prisma } from "@prisma/client";
import { enrichmentFailureService } from "../services/enrichmentFailureService";
import { lastFmService } from "../services/lastfm";
import { LastFmAccessError } from "../services/lastfmAccess";
import { prisma } from "../utils/db";
import { toErrorMessage } from "../utils/errors";
import {
    LOOKUP_FAILED_TAG,
    NO_MOOD_TAGS_TAG,
    NOT_FOUND_TAG,
} from "../utils/moodTagMarkers";

import { filterMoodTags } from "./enrichmentMoodTags";
import { withTimeout } from "./enrichmentTimeout";

const LOOKUP_TIMEOUT_MS = 30_000;

/** A song with the names that Last.fm needs. */
export type TaggableTrack = Prisma.TrackGetPayload<{
    include: { album: { include: { artist: { select: { name: true } } } } };
}>;

/** Read a song from Last.fm. A key that may not read data finds no song. */
async function loadTrackInfo(artistName: string, title: string) {
    try {
        return await lastFmService.getTrackInfo(artistName, title);
    } catch (error) {
        if (error instanceof LastFmAccessError) return null;
        throw error;
    }
}

/** Tags to store. A mark stands in for them when there are none. */
function toStoredTags(info: Awaited<ReturnType<typeof loadTrackInfo>>) {
    const tags = info?.toptags?.tag;
    if (!tags) return [NOT_FOUND_TAG];
    const moodTags = filterMoodTags(tags.map((tag: any) => tag.name));
    return moodTags.length > 0 ? moodTags : [NO_MOOD_TAGS_TAG];
}

/** Look up and store the mood tags of a song. Throws when the lookup fails. */
export async function enrichTrackMoodTags(
    track: TaggableTrack,
): Promise<string[]> {
    const info = await withTimeout(
        loadTrackInfo(track.album.artist.name, track.title),
        LOOKUP_TIMEOUT_MS,
        `Timeout enriching track: ${track.title}`,
    );
    const lastfmTags = toStoredTags(info);
    await prisma.track.update({
        where: { id: track.id },
        data: { lastfmTags },
    });
    return lastfmTags;
}

/**
 * Record a failed tag lookup. A song that keeps failing counts as done, so that
 * it does not hold up the others.
 */
export async function recordTrackTagFailure(
    track: TaggableTrack,
    error: unknown,
): Promise<void> {
    const errorMessage = toErrorMessage(error);
    const failure = await enrichmentFailureService.recordFailure({
        entityType: "track",
        entityId: track.id,
        entityName: `${track.album.artist.name} - ${track.title}`,
        errorMessage,
        errorCode: errorMessage.includes("Timeout")
            ? "TIMEOUT_ERROR"
            : "LASTFM_ERROR",
        metadata: { albumId: track.albumId, filePath: track.filePath },
    });
    if (!failure || failure.retryCount < failure.maxRetries) return;
    await prisma.track.update({
        where: { id: track.id },
        data: { lastfmTags: [LOOKUP_FAILED_TAG] },
    });
}
