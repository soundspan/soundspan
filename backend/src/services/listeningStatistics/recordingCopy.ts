import type { PlaybackBlock } from "../playbackBlock";

/** Where a play came from. A gone library track may have been local or a peer's. */
export type PlaySource = "local" | "peer" | "tidal" | "youtube" | "unknown";

/** Why a recording cannot be played by this listener. */
export type UnplayableReason = PlaybackBlock | "recording_deleted";

/** One stored copy of a recording, or the snapshot of a deleted copy. */
export interface RecordingCopy {
    /** `Play.recordedTrackKey` format. */
    key: string;
    source: PlaySource;
    /** False when only the play's snapshot is left. */
    isStored: boolean;
    title: string | null;
    artist: { id: string | null; name: string } | null;
    album: { id: string | null; title: string; coverArt: string | null } | null;
    unplayableReason: UnplayableReason | null;
    recordingMbid: string | null;
    audioHash: string | null;
    /** Copy that this one duplicates, as linked by federation. */
    dedupOfKey: string | null;
    /** Set for library copies only. */
    library: {
        /** Not removed, and in an album that the library shows. */
        isVisible: boolean;
        /** Hidden behind `dedupOfKey` by the library's browse rule. */
        isDeduplicated: boolean;
    } | null;
}

/** Plays of one copy in some span of history. */
export interface CopyPlays {
    key: string;
    plays: number;
    firstPlayedAt: Date;
    lastPlayedAt: Date;
}
