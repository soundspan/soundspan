/**
 * Finds the songs that a listener does not want recommended. A dislike of a
 * TIDAL or YouTube Music copy counts for the library track it is mapped to.
 * Read-only and always scoped to one listener.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { buildTrackPreferenceScoreMapForUser } from "./libraryTrackPreferences";
import { TRACK_DISLIKE_ENTITY_TYPE } from "./trackPreference";

type DislikeClient = Prisma.TransactionClient | typeof prisma;

/** Newest dislikes that a query leaves out before the exact check. */
const MAX_PREFILTERED_DISLIKES = 5_000;
/** Most dislikes of TIDAL and YouTube Music songs that one read returns. */
export const MAX_PROVIDER_DISLIKES = 30_000;

/** Row ids of provider songs. */
export interface ProviderRowIds {
    tidalIds: string[];
    youtubeIds: string[];
}

/** Ids among `trackIds` whose latest signal is a dislike. */
async function findDirectDislikes(
    userId: string,
    trackIds: string[],
    client: DislikeClient,
): Promise<string[]> {
    const scores = await buildTrackPreferenceScoreMapForUser(
        userId,
        trackIds,
        client,
    );
    return [...scores].flatMap(([id, score]) => (score < 0 ? [id] : []));
}

/**
 * The listener's dislikes of provider songs. A like wins when both rows exist,
 * which only two requests at once or an older server can cause.
 */
export function providerDislikeWhere(
    userId: string,
): Prisma.DislikedRemoteTrackWhereInput {
    const isLiked = { is: { likedBy: { some: { userId } } } };
    return {
        userId,
        NOT: { OR: [{ trackTidal: isLiked }, { trackYtMusic: isLiked }] },
    };
}

/** Active mappings of a library track to a disliked provider song. */
function dislikedCopyWhere(userId: string): Prisma.TrackMappingWhereInput {
    const isDisliked = {
        is: {
            dislikedBy: { some: { userId } },
            likedBy: { none: { userId } },
        },
    };
    return {
        stale: false,
        OR: [{ trackTidal: isDisliked }, { trackYtMusic: isDisliked }],
    };
}

/** Ids among `trackIds` with a disliked TIDAL or YouTube Music copy. */
async function findDislikedCopies(
    userId: string,
    trackIds: string[],
    client: DislikeClient,
): Promise<string[]> {
    const mappings = await client.trackMapping.findMany({
        where: { ...dislikedCopyWhere(userId), trackId: { in: trackIds } },
        select: { trackId: true },
    });
    return mappings.flatMap(({ trackId }) => trackId ?? []);
}

/** Library tracks that have a disliked TIDAL or YouTube Music copy. */
export async function loadTracksWithDislikedCopy(
    userId: string,
): Promise<string[]> {
    const mappings = await prisma.trackMapping.findMany({
        where: { ...dislikedCopyWhere(userId), trackId: { not: null } },
        select: { trackId: true },
        take: MAX_PROVIDER_DISLIKES,
    });
    return mappings.flatMap(({ trackId }) => trackId ?? []);
}

/** Library tracks among `trackIds` that must not be recommended. */
export async function findDislikedTrackIds(
    userId: string,
    trackIds: readonly string[],
    client: DislikeClient = prisma,
): Promise<Set<string>> {
    const ids = [...new Set(trackIds)];
    if (ids.length === 0) return new Set();
    const [direct, copies] = await Promise.all([
        findDirectDislikes(userId, ids, client),
        findDislikedCopies(userId, ids, client),
    ]);
    return new Set([...direct, ...copies]);
}

/** Drop the disliked library tracks. Without a listener nothing is disliked. */
export async function withoutDislikedTracks(
    userId: string | undefined,
    trackIds: string[],
    client: DislikeClient = prisma,
): Promise<string[]> {
    if (!userId) return trackIds;
    const disliked = await findDislikedTrackIds(userId, trackIds, client);
    return disliked.size === 0
        ? trackIds
        : trackIds.filter((id) => !disliked.has(id));
}

/**
 * The newest disliked library track ids. Queries leave them out so that
 * disliked tracks do not use up a page. The caller still makes the exact check.
 */
export async function loadNewestDislikedTrackIds(
    userId: string | undefined,
): Promise<string[]> {
    if (!userId) return [];
    const rows = await prisma.dislikedEntity.findMany({
        where: { userId, entityType: TRACK_DISLIKE_ENTITY_TYPE },
        orderBy: [{ dislikedAt: "desc" }, { id: "asc" }],
        take: MAX_PREFILTERED_DISLIKES,
        select: { entityId: true },
    });
    const ids = rows.map((row) => row.entityId);
    return findDirectDislikes(userId, ids, prisma);
}

/** Provider rows among the given ids that the listener dislikes. */
export async function findDislikedProviderRows(
    userId: string,
    { tidalIds, youtubeIds }: ProviderRowIds,
): Promise<ProviderRowIds> {
    if (tidalIds.length + youtubeIds.length === 0) {
        return { tidalIds: [], youtubeIds: [] };
    }
    const rows = await prisma.dislikedRemoteTrack.findMany({
        where: {
            ...providerDislikeWhere(userId),
            OR: [
                { trackTidalId: { in: tidalIds } },
                { trackYtMusicId: { in: youtubeIds } },
            ],
        },
        select: { trackTidalId: true, trackYtMusicId: true },
    });
    return {
        tidalIds: rows.flatMap((row) => row.trackTidalId ?? []),
        youtubeIds: rows.flatMap((row) => row.trackYtMusicId ?? []),
    };
}
