import type {
    PlayedTrack,
    PlayHistoryEntry,
    StatisticsRecording,
} from "@/lib/api/plays";
import type { Track } from "@/lib/audio-state-context";

/** Maps a played track to the shape the player takes. */
export function toAudioTrack(track: PlayedTrack): Track {
    const artist = track.artist ?? track.album?.artist;
    return {
        id: track.id,
        title: track.title,
        displayTitle: track.displayTitle,
        duration: track.duration,
        filePath: track.filePath,
        source: track.source,
        peer: track.peer,
        streamSource: remoteSource(track),
        tidalTrackId:
            track.tidalTrackId ?? track.provider?.tidalTrackId ?? undefined,
        youtubeVideoId:
            track.youtubeVideoId ?? track.provider?.youtubeVideoId ?? undefined,
        artist: {
            id: artist?.id ?? undefined,
            name: artist?.name || "Unknown Artist",
            mbid: artist?.mbid,
        },
        album: {
            id: track.album?.id ?? undefined,
            title: track.album?.title || "Unknown Album",
            coverArt: track.album?.coverArt ?? undefined,
        },
    };
}

/** The remote source of a track, or undefined for a local one. */
export function remoteSource(track: PlayedTrack): Track["streamSource"] {
    if (track.streamSource) return track.streamSource;
    return track.source === "tidal" || track.source === "youtube"
        ? track.source
        : undefined;
}

/** Tells whether a play can be repeated. Older servers send no playback field. */
export function isPlayableEntry(entry: PlayHistoryEntry): boolean {
    return entry.track.playback?.isPlayable !== false;
}

/**
 * Builds the queue for a click on one history row: every playable row, started
 * at the clicked one. Returns null when that row cannot be played.
 */
export function buildHistoryQueue(
    entries: readonly PlayHistoryEntry[],
    clicked: PlayHistoryEntry,
): { tracks: Track[]; startIndex: number } | null {
    const playable = entries.filter(isPlayableEntry);
    const startIndex = playable.findIndex(({ id }) => id === clicked.id);
    if (startIndex < 0) return null;
    return {
        tracks: playable.map(({ track }) => toAudioTrack(track)),
        startIndex,
    };
}

/** The tracks of a ranking that can be played, in ranking order. */
export function playableTracks(
    recordings: readonly StatisticsRecording[],
): Track[] {
    return recordings.flatMap(({ playback, track }) =>
        playback.isPlayable && track ? [toAudioTrack(track)] : [],
    );
}

/** Describes when a play happened, relative to now for the last day. */
export function formatPlayedAt(isoDate: string, nowMs: number): string {
    const parsed = Date.parse(isoDate);
    if (Number.isNaN(parsed)) return "";
    const diffMs = nowMs - parsed;
    if (diffMs < 60_000) return "Just now";
    if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
    if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`;
    return new Date(parsed).toLocaleDateString();
}
