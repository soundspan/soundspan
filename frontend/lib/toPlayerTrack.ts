import type {
    FederatedTrackPeer,
    UnifiedTrackSource,
} from "@soundspan/media-metadata-contract";
import type { Track } from "@/lib/audio-state-context";

interface PlayableArtist {
    id?: string | null;
    name?: string | null;
}

/**
 * The track fields that playlist, liked-song, mix and group responses share.
 * Mix rows name the cover `coverUrl` and keep the album id on the track.
 */
export interface PlayableTrackPayload {
    id: string;
    title: string;
    duration: number;
    artist?: PlayableArtist | null;
    albumId?: string | null;
    album?: {
        id?: string | null;
        title?: string | null;
        coverArt?: string | null;
        coverUrl?: string | null;
        artist?: PlayableArtist | null;
        albumLoudnessLufs?: number | null;
        albumTruePeakDb?: number | null;
    } | null;
    source?: UnifiedTrackSource;
    peer?: FederatedTrackPeer;
    streamSource?: "peer" | "tidal" | "youtube";
    tidalTrackId?: number | string | null;
    youtubeVideoId?: string | null;
    provider?: {
        tidalTrackId?: number | null;
        youtubeVideoId?: string | null;
    };
    loudnessLufs?: number | null;
    truePeakDb?: number | null;
}

type StreamFields = Pick<
    Track,
    "streamSource" | "tidalTrackId" | "youtubeVideoId"
>;

function toStreamFields(track: PlayableTrackPayload): StreamFields {
    const streamSource =
        track.streamSource ??
        (track.source === "tidal" || track.source === "youtube"
            ? track.source
            : undefined);
    if (streamSource === "tidal") {
        const id = Number(track.tidalTrackId ?? track.provider?.tidalTrackId);
        return {
            streamSource,
            tidalTrackId: Number.isSafeInteger(id) && id > 0 ? id : undefined,
        };
    }
    if (streamSource === "youtube") {
        return {
            streamSource,
            youtubeVideoId:
                track.youtubeVideoId ??
                track.provider?.youtubeVideoId ??
                undefined,
        };
    }
    return streamSource ? { streamSource } : {};
}

/**
 * Maps a track from an API response onto the shape that the player takes. It
 * keeps what playback depends on: the stream source with its provider id, the
 * peer, and the loudness measurements for volume leveling.
 */
export function toPlayerTrack(track: PlayableTrackPayload): Track {
    const { album } = track;
    const artist = track.artist ?? album?.artist;
    return {
        id: track.id,
        title: track.title,
        duration: track.duration,
        artist: {
            id: artist?.id ?? undefined,
            name: artist?.name || "Unknown Artist",
        },
        album: {
            id: album?.id ?? track.albumId ?? undefined,
            title: album?.title || "Unknown Album",
            coverArt: album?.coverArt ?? album?.coverUrl ?? undefined,
            albumLoudnessLufs: album?.albumLoudnessLufs ?? null,
            albumTruePeakDb: album?.albumTruePeakDb ?? null,
        },
        source: track.source,
        peer: track.peer,
        loudnessLufs: track.loudnessLufs ?? null,
        truePeakDb: track.truePeakDb ?? null,
        ...toStreamFields(track),
    };
}
