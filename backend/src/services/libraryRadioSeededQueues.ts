/** Radio queues that grow from seed songs: a playlist or a list of tracks. */
import { prisma } from "../utils/db";
import { MY_LIKED_PLAYLIST_ID } from "../utils/libraryRouteSupport";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { buildMultiTrackRadio } from "./libraryRadioBuilder";
import {
    pickTracks,
    rejectRadio,
    type RadioPicks,
    type RadioQueueInput,
    type RadioRejection,
} from "./libraryRadioQueue";
import { loadNewestDislikedTrackIds } from "./trackDislikes";

/** Ids that one query excludes at most. PostgreSQL limits bound values. */
const MAX_EXCLUDED_IDS = 30_000;

/** Radio from seed songs, without the seeds and the disliked songs. */
async function buildSeededQueue(
    seedTrackIds: string[],
    { limit, userId }: RadioQueueInput,
): Promise<RadioPicks> {
    if (seedTrackIds.length === 0) return pickTracks([]);
    const disliked = await loadNewestDislikedTrackIds(userId);
    // The seeds of a large playlist must leave room in PostgreSQL's limit.
    const room = Math.max(0, MAX_EXCLUDED_IDS - seedTrackIds.length);
    const excluded = [...seedTrackIds, ...disliked.slice(0, room)];
    const { trackIds } = await buildMultiTrackRadio(
        seedTrackIds,
        excluded,
        limit,
        userId,
    );
    return pickTracks(trackIds);
}

async function loadLikedSeeds(
    userId: string | undefined,
): Promise<RadioPicks | RadioRejection> {
    if (!userId) {
        return rejectRadio(
            401,
            "Authentication required for liked playlist radio",
        );
    }
    const likedEntries = await prisma.likedTrack.findMany({
        where: {
            userId,
            track: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
        },
        select: { trackId: true },
    });
    logger.debug(
        `[Radio:playlist] Seeding from My Liked: ${likedEntries.length} tracks`,
    );
    return pickTracks(likedEntries.map((entry) => entry.trackId));
}

/** Local songs of a playlist that the listener may read. */
async function loadPlaylistSeeds(
    playlistId: string,
    userId: string | undefined,
): Promise<RadioPicks | RadioRejection> {
    const playlist = await prisma.playlist.findUnique({
        where: { id: playlistId },
        select: { userId: true, isPublic: true },
    });
    if (!playlist) return rejectRadio(404, "Playlist not found");
    if (!playlist.isPublic && playlist.userId !== userId) {
        return rejectRadio(403, "Access denied to private playlist");
    }

    // Only local tracks have analysis data
    const items = await prisma.playlistItem.findMany({
        where: {
            playlistId,
            trackId: { not: null },
            track: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
        },
        select: { trackId: true },
    });
    const seedTrackIds = items.flatMap((item) => item.trackId ?? []);
    logger.debug(
        `[Radio:playlist] Seeding from playlist ${playlistId}: ${seedTrackIds.length} local tracks`,
    );
    return pickTracks(seedTrackIds);
}

/** Songs that sound like a playlist, or like the listener's liked songs. */
export async function buildPlaylistQueue(
    input: RadioQueueInput,
): Promise<RadioPicks | RadioRejection> {
    const { value: playlistId, userId } = input;
    if (!playlistId) {
        return rejectRadio(400, "Playlist ID required for playlist radio");
    }
    const seeds =
        playlistId === MY_LIKED_PLAYLIST_ID
            ? await loadLikedSeeds(userId)
            : await loadPlaylistSeeds(playlistId, userId);
    return seeds.ok ? buildSeededQueue(seeds.trackIds, input) : seeds;
}

/** Songs that sound like a comma-separated list of tracks. */
export async function buildTracksQueue(
    input: RadioQueueInput,
): Promise<RadioPicks | RadioRejection> {
    if (!input.value) {
        return rejectRadio(400, "Track IDs required for tracks radio");
    }
    const seedTrackIds = input.value
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    logger.debug(
        `[Radio:tracks] Seeding from ${seedTrackIds.length} track IDs`,
    );
    return buildSeededQueue(seedTrackIds, input);
}
