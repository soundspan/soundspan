/**
 * Stores what a listener thinks of a TIDAL or YouTube Music song. A song has at
 * most one signal: setting one removes the other in the same transaction. Two
 * requests at once, or an older server, can still leave both. Then the like wins.
 */
import { prisma } from "../utils/db";
import {
    resolveTrackPreference,
    type ResolvedTrackPreference,
    type TrackPreferenceSignal,
} from "./trackPreference";

/** A song by the id of its service. */
export type RemoteTrackIdentity =
    | { provider: "tidal"; tidalId: number }
    | { provider: "youtube"; videoId: string };

/** A stored provider song. */
export interface RemoteTrackRow {
    provider: "tidal" | "youtube";
    id: string;
}

/** Find a song that the server already stores. */
export async function findRemoteTrackRow(
    identity: RemoteTrackIdentity,
): Promise<RemoteTrackRow | null> {
    const row =
        identity.provider === "tidal"
            ? await prisma.trackTidal.findUnique({
                  where: { tidalId: identity.tidalId },
                  select: { id: true },
              })
            : await prisma.trackYtMusic.findUnique({
                  where: { videoId: identity.videoId },
                  select: { id: true },
              });
    return row && { provider: identity.provider, id: row.id };
}

/** Columns that name the song in a like or a dislike. */
const reference = ({ provider, id }: RemoteTrackRow) =>
    provider === "tidal" ? { trackTidalId: id } : { trackYtMusicId: id };

/** Unique key of the listener's like or dislike of the song. */
const uniqueKey = (userId: string, { provider, id }: RemoteTrackRow) =>
    provider === "tidal"
        ? { userId_trackTidalId: { userId, trackTidalId: id } }
        : { userId_trackYtMusicId: { userId, trackYtMusicId: id } };

/** Read the stored signal. A song that was never stored is neutral. */
export async function loadRemoteTrackPreference(
    userId: string,
    identity: RemoteTrackIdentity,
): Promise<ResolvedTrackPreference> {
    const row = await findRemoteTrackRow(identity);
    if (!row) return resolveTrackPreference({});
    const where = uniqueKey(userId, row);
    const [liked, disliked] = await Promise.all([
        prisma.likedRemoteTrack.findUnique({
            where,
            select: { likedAt: true },
        }),
        prisma.dislikedRemoteTrack.findUnique({
            where,
            select: { dislikedAt: true },
        }),
    ]);
    return resolveTrackPreference(
        liked ?? { dislikedAt: disliked?.dislikedAt },
    );
}

/** Store a like or a dislike of a stored song. */
export async function saveRemoteTrackPreference(
    userId: string,
    row: RemoteTrackRow,
    signal: Exclude<TrackPreferenceSignal, "clear">,
    now: Date,
): Promise<ResolvedTrackPreference> {
    const where = uniqueKey(userId, row);
    const song = { userId, ...reference(row) };
    if (signal === "thumbs_up") {
        await prisma.$transaction([
            prisma.dislikedRemoteTrack.deleteMany({ where: song }),
            prisma.likedRemoteTrack.upsert({
                where,
                create: { ...song, likedAt: now },
                update: { likedAt: now },
            }),
        ]);
        return resolveTrackPreference({ likedAt: now });
    }
    await prisma.$transaction([
        prisma.likedRemoteTrack.deleteMany({ where: song }),
        prisma.dislikedRemoteTrack.upsert({
            where,
            create: { ...song, dislikedAt: now },
            update: { dislikedAt: now },
        }),
    ]);
    return resolveTrackPreference({ dislikedAt: now });
}

/** Remove the listener's like or dislike. */
export async function clearRemoteTrackPreference(
    userId: string,
    identity: RemoteTrackIdentity,
): Promise<ResolvedTrackPreference> {
    const row = await findRemoteTrackRow(identity);
    if (row) {
        const where = { userId, ...reference(row) };
        await prisma.$transaction([
            prisma.likedRemoteTrack.deleteMany({ where }),
            prisma.dislikedRemoteTrack.deleteMany({ where }),
        ]);
    }
    return resolveTrackPreference({});
}
