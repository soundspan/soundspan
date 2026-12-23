/**
 * playRecorder — the only module that writes `Play` rows.
 *
 * Every play carries a snapshot of the track's identity, title, artist and
 * album, so history keeps them after the track is purged, its peer is removed
 * or provider garbage collection deletes the row.
 *
 * Plays that carry a client play id are idempotent: `recordPlayOnce` creates
 * at most one row per user and id, and `completePlay` forwards at most one
 * scrobble. Plays without an id have no identity and are never deduplicated
 * here, apart from the time window that `recordStreamPlay` applies.
 */
import type { Play, Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { playTrackKey } from "./playTrackKey";
import { forwardScrobbleIsolated } from "./scrobbleForwarder";
import type { ScrobbleKind } from "./scrobbleTypes";

const STREAM_REPEAT_WINDOW_MS = 30 * 1000;

interface TrackMetadata {
    title: string;
    artist: string;
    album: string;
}

/** The persisted track a play refers to, by the row id of its source table. */
export type PlayTarget =
    | { source: "LIBRARY"; trackId: string }
    | ({
          source: "TIDAL";
          trackTidalId: string;
          tidalTrackId: number;
      } & TrackMetadata)
    | ({
          source: "YOUTUBE_MUSIC";
          trackYtMusicId: string;
          youtubeVideoId: string;
      } & TrackMetadata);

/** One play of one track by one user. */
export interface PlayRecord {
    userId: string;
    target: PlayTarget;
    playedAt: Date;
}

const REFERENCED_TRACK = {
    track: { select: { duration: true } },
    trackTidal: { select: { duration: true } },
    trackYtMusic: { select: { duration: true } },
} satisfies Prisma.PlayInclude;

/** A play with the duration of the track it refers to, if that still exists. */
export type IdentifiedPlay = Prisma.PlayGetPayload<{
    include: typeof REFERENCED_TRACK;
}>;

type Snapshot = Pick<
    Prisma.PlayUncheckedCreateInput,
    "recordedTrackKey" | "recordedTitle" | "recordedArtist" | "recordedAlbum"
>;

function toSnapshot(
    recordedTrackKey: string,
    metadata: TrackMetadata | undefined,
): Snapshot {
    return {
        recordedTrackKey,
        recordedTitle: metadata?.title ?? null,
        recordedArtist: metadata?.artist ?? null,
        recordedAlbum: metadata?.album ?? null,
    };
}

async function loadLocalSnapshots(
    trackIds: string[],
): Promise<(trackId: string) => Snapshot> {
    const tracks = await prisma.track.findMany({
        where: { id: { in: [...new Set(trackIds)] } },
        select: {
            id: true,
            title: true,
            album: {
                select: { title: true, artist: { select: { name: true } } },
            },
        },
    });
    const metadata = new Map(
        tracks.map((track) => [
            track.id,
            {
                title: track.title,
                artist: track.album.artist.name,
                album: track.album.title,
            },
        ]),
    );
    return (trackId) =>
        toSnapshot(
            playTrackKey({ source: "local", trackId }),
            metadata.get(trackId),
        );
}

async function loadLocalSnapshot(trackId: string): Promise<Snapshot> {
    const snapshotOf = await loadLocalSnapshots([trackId]);
    return snapshotOf(trackId);
}

async function toPlayData({
    userId,
    target,
    playedAt,
}: PlayRecord): Promise<Prisma.PlayUncheckedCreateInput> {
    const base = { userId, source: target.source, playedAt };
    if (target.source === "LIBRARY") {
        const { trackId } = target;
        return { ...base, trackId, ...(await loadLocalSnapshot(trackId)) };
    }
    if (target.source === "TIDAL") {
        const { trackTidalId, tidalTrackId } = target;
        const key = playTrackKey({ source: "tidal", tidalTrackId });
        return { ...base, trackTidalId, ...toSnapshot(key, target) };
    }
    const { trackYtMusicId, youtubeVideoId } = target;
    const key = playTrackKey({ source: "youtube", youtubeVideoId });
    return { ...base, trackYtMusicId, ...toSnapshot(key, target) };
}

/** Records a play that has no client identity. Every call adds a play. */
export async function recordPlay(record: PlayRecord): Promise<Play> {
    return prisma.play.create({ data: await toPlayData(record) });
}

/**
 * Records a play for an API client that streams a library track without
 * reporting plays itself. Requests for the same track within 30 seconds of
 * its last play count as one. The check is best effort: concurrent first
 * requests can each add a play. Clients that need exactness report plays.
 */
export async function recordStreamPlay(
    userId: string,
    trackId: string,
): Promise<void> {
    const recent = await prisma.play.findFirst({
        where: {
            userId,
            trackId,
            playedAt: { gte: new Date(Date.now() - STREAM_REPEAT_WINDOW_MS) },
        },
        orderBy: { playedAt: "desc" },
    });
    if (recent) return;
    await prisma.play.create({
        data: { userId, trackId, ...(await loadLocalSnapshot(trackId)) },
    });
}

/** Records submitted Subsonic plays at the client's times, without dedupe. */
export async function recordSubsonicPlays(
    userId: string,
    plays: ReadonlyArray<{ trackId: string; playedAt: Date }>,
): Promise<void> {
    if (plays.length === 0) return;
    const snapshotOf = await loadLocalSnapshots(
        plays.map((play) => play.trackId),
    );
    await prisma.play.createMany({
        data: plays.map(({ trackId, playedAt }) => ({
            userId,
            trackId,
            playedAt,
            ...snapshotOf(trackId),
        })),
    });
}

/** Finds the play that a user recorded under a client play id. */
export async function findPlayByClientId(
    userId: string,
    clientPlayId: string,
): Promise<IdentifiedPlay | null> {
    return prisma.play.findUnique({
        where: { userId_clientPlayId: { userId, clientPlayId } },
        include: REFERENCED_TRACK,
    });
}

/**
 * Records a play at most once per user and client play id. Concurrent calls
 * return the same play, and exactly one of them reports `created`.
 */
export async function recordPlayOnce(
    record: PlayRecord & { clientPlayId: string },
): Promise<{ play: IdentifiedPlay; created: boolean }> {
    const { userId, clientPlayId } = record;
    const { count } = await prisma.play.createMany({
        data: [{ ...(await toPlayData(record)), clientPlayId }],
        skipDuplicates: true,
    });
    const play = await findPlayByClientId(userId, clientPlayId);
    if (!play) throw new Error("Recorded play is missing");
    return { play, created: count === 1 };
}

/**
 * Marks a play as a finished listen. Exactly one caller wins the update and
 * forwards one scrobble. Repeats return the play and forward nothing. Returns
 * null when the user has no play with this id.
 *
 * One window remains: if the process dies after the update commits and before
 * the queue accepts the job, the play is complete but its scrobble is never
 * sent. Forwarding first would instead risk sending a scrobble twice.
 */
export async function completePlay(
    userId: string,
    clientPlayId: string,
): Promise<IdentifiedPlay | null> {
    const play = await findPlayByClientId(userId, clientPlayId);
    if (!play || play.completedAt) return play;
    const completedAt = new Date();
    const { count } = await prisma.play.updateMany({
        where: { userId, clientPlayId, completedAt: null },
        data: { completedAt },
    });
    if (count === 0) return findPlayByClientId(userId, clientPlayId);
    forwardRecordedPlay(play, "scrobble");
    return { ...play, completedAt };
}

/** Announces a play that just started, unless the user started a later one. */
export async function forwardNowPlaying(play: IdentifiedPlay): Promise<void> {
    const later = await prisma.play.findFirst({
        // Subsonic clients can date plays in the future. Those are not later.
        where: {
            userId: play.userId,
            playedAt: { gt: play.playedAt, lte: new Date() },
        },
        select: { id: true },
    });
    if (!later) forwardRecordedPlay(play, "now_playing");
}

/** Forwards a recorded play to the user's connected scrobbling services. */
function forwardRecordedPlay(play: IdentifiedPlay, kind: ScrobbleKind): void {
    if (!play.recordedTitle || !play.recordedArtist) return;
    const referenced = play.track ?? play.trackTidal ?? play.trackYtMusic;
    forwardScrobbleIsolated({
        userId: play.userId,
        mediaType: "music",
        kind,
        listenedAt: play.playedAt,
        playId: play.id,
        track: {
            title: play.recordedTitle,
            artist: play.recordedArtist,
            album: play.recordedAlbum ?? undefined,
            durationSeconds: referenced?.duration,
        },
    });
}
