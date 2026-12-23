import type { IdentifiedPlay, PlayTarget } from "../services/playRecorder";
import { resolveRemoteTrackMetadataForRequest } from "../services/remoteTrackMetadataResolver";
import { trackMappingService } from "../services/trackMappingService";
import { prisma } from "../utils/db";
import { TRACK_VISIBLE_WHERE } from "../utils/librarySorting";
import type { PlayTrackRequest } from "./playRequest";

type RemoteTrackRequest = Exclude<PlayTrackRequest, { source: "local" }>;
type RemotePlayTarget = Exclude<PlayTarget, { source: "LIBRARY" }>;

/** The stored track to record, plus the duration that remote sources report. */
export type ResolvedPlayTarget =
    | { target: Extract<PlayTarget, { source: "LIBRARY" }> }
    | { target: RemotePlayTarget; durationSeconds: number };

async function resolveTidalTarget(
    userId: string,
    track: Extract<RemoteTrackRequest, { source: "tidal" }>,
): Promise<ResolvedPlayTarget> {
    const { title, artist, album, duration, tidalTrackId } = track;
    const metadata = await resolveRemoteTrackMetadataForRequest({
        provider: "tidal",
        userId,
        tidalId: tidalTrackId,
        metadata: { title, artist, album, duration },
    });
    const ensured = await trackMappingService.ensureRemoteTrack({
        provider: "tidal",
        tidalId: tidalTrackId,
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        duration: metadata.duration,
        isrc: metadata.isrc,
        explicit: metadata.explicit,
    });
    return {
        target: {
            source: "TIDAL",
            trackTidalId: ensured.id,
            title: metadata.title,
            artist: metadata.artist,
            album: metadata.album,
        },
        durationSeconds: metadata.duration,
    };
}

async function resolveYouTubeTarget(
    userId: string,
    track: Extract<RemoteTrackRequest, { source: "youtube" }>,
): Promise<ResolvedPlayTarget> {
    const { title, artist, album, duration, thumbnailUrl } = track;
    const metadata = await resolveRemoteTrackMetadataForRequest({
        provider: "youtube",
        userId,
        videoId: track.youtubeVideoId,
        metadata: { title, artist, album, duration, thumbnailUrl },
    });
    const ensured = await trackMappingService.ensureRemoteTrack({
        provider: "youtube",
        videoId: track.youtubeVideoId,
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        duration: metadata.duration,
        thumbnailUrl: metadata.thumbnailUrl,
    });
    return {
        target: {
            source: "YOUTUBE_MUSIC",
            trackYtMusicId: ensured.id,
            title: metadata.title,
            artist: metadata.artist,
            album: metadata.album,
        },
        durationSeconds: metadata.duration,
    };
}

/**
 * Matches a play request to a stored track. Remote tracks are stored on first
 * use. Returns null when a library track does not exist or is not visible.
 */
export async function resolvePlayTarget(
    userId: string,
    track: PlayTrackRequest,
): Promise<ResolvedPlayTarget | null> {
    if (track.source === "tidal") return resolveTidalTarget(userId, track);
    if (track.source === "youtube") return resolveYouTubeTarget(userId, track);
    const visible = await prisma.track.findUnique({
        where: { id: track.trackId, ...TRACK_VISIBLE_WHERE },
    });
    return visible
        ? { target: { source: "LIBRARY", trackId: track.trackId } }
        : null;
}

/**
 * Tells whether a recorded play is a play of the requested track. When the
 * stored track is gone only the source can be compared, and a match counts:
 * a retry must still find its play after the track is purged.
 */
export function isPlayOfTrack(
    play: IdentifiedPlay,
    track: PlayTrackRequest,
): boolean {
    if (track.source === "tidal") {
        return (
            play.source === "TIDAL" &&
            (!play.trackTidal || play.trackTidal.tidalId === track.tidalTrackId)
        );
    }
    if (track.source === "youtube") {
        return (
            play.source === "YOUTUBE_MUSIC" &&
            (!play.trackYtMusic ||
                play.trackYtMusic.videoId === track.youtubeVideoId)
        );
    }
    return (
        play.source === "LIBRARY" &&
        (!play.trackId || play.trackId === track.trackId)
    );
}
