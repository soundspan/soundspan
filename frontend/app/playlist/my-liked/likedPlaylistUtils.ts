import type { LikedPlaylistTrack } from "@/lib/api";
import type { Track as AudioTrack } from "@/lib/audio-state-context";
import { toPlayerTrack } from "@/lib/toPlayerTrack";

// Re-export the type for test convenience
export type { LikedPlaylistTrack };

/** Converts a liked song to the player's track shape, with its file path. */
export function toAudioTrack(track: LikedPlaylistTrack): AudioTrack {
    return { ...toPlayerTrack(track), filePath: track.filePath || undefined };
}
