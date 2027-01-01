import type { PlaylistDetailTrackItem } from "@/lib/api";
import type { Track as AudioTrack } from "@/lib/audio-context";
import { toPlayerTrack } from "@/lib/toPlayerTrack";

export const TRACK_REMOVED_TOOLTIP =
    "File removed from library — restore the file to bring it back";

/** Playlist row whose track is present and currently playable. */
export interface PlayablePlaylistItem extends PlaylistDetailTrackItem {
    track: NonNullable<PlaylistDetailTrackItem["track"]>;
}

/** Returns whether a playlist row can be played right now. */
export function isPlayableTrackItem(
    item: PlaylistDetailTrackItem,
): item is PlayablePlaylistItem {
    return Boolean(item.track && item.playback?.isPlayable !== false);
}

/** Returns whether a playlist row is a locally sourced playable track. */
export function isLocalPlayableTrackItem(
    item: PlaylistDetailTrackItem,
): item is PlayablePlaylistItem {
    if (!isPlayableTrackItem(item)) return false;
    return (
        item.track.source !== "federated" &&
        (item.provider?.source || "local") === "local"
    );
}

/** Explains why a playlist row cannot be played. */
export function getUnplayableMessage(item: PlaylistDetailTrackItem): string {
    if (item.playback?.reason === "track_removed") {
        return TRACK_REMOVED_TOOLTIP;
    }
    if (item.playback?.reason === "peer_offline") {
        return "This peer is offline.";
    }
    return (
        item.playback?.message ||
        "Playback is unavailable for this track right now."
    );
}

/** Maps a playable playlist row onto the audio-context track shape. */
export function toAudioTrack(item: PlayablePlaylistItem): AudioTrack {
    return toPlayerTrack(item.track);
}
