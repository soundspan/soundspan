import type { PlaybackAvailability } from "../../playbackBlock";
import type { GoneTrackTally, StoredTrackTally } from "../playTallies";
import type { CopyPlays, RecordingCopy } from "../recordingCopy";

/** What a listener with these services and playable peers can stream. */
export function access(
    providers: { tidal?: boolean; youtube?: boolean } = {},
    ...peerIds: string[]
): PlaybackAvailability {
    return {
        providers: { tidal: false, youtube: false, ...providers },
        playablePeerIds: new Set(peerIds),
    };
}

/** A visible local copy with its own identity. */
export function copy(
    key: string,
    overrides: Partial<RecordingCopy> = {},
): RecordingCopy {
    return {
        key,
        source: "local",
        isStored: true,
        title: `Title of ${key}`,
        artist: { id: `artist of ${key}`, name: `Artist of ${key}` },
        album: { id: `album of ${key}`, title: "Album", coverArt: null },
        unplayableReason: null,
        recordingMbid: null,
        audioHash: null,
        dedupOfKey: null,
        library: { isVisible: true, isDeduplicated: false },
        ...overrides,
    };
}

export const byKey = (...copies: RecordingCopy[]) =>
    new Map(copies.map((entry) => [entry.key, entry]));

/** Plays of one copy; `last` and `first` are days in January 2026. */
export function played(
    key: string,
    plays: number,
    last = 1,
    first = last,
): CopyPlays {
    return {
        key,
        plays,
        firstPlayedAt: new Date(Date.UTC(2026, 0, first)),
        lastPlayedAt: new Date(Date.UTC(2026, 0, last)),
    };
}

const span = (plays: number, first: number, last: number) => ({
    plays,
    firstPlayedAt: new Date(Date.UTC(2026, 0, first)),
    lastPlayedAt: new Date(Date.UTC(2026, 0, last)),
});

/** Plays of one stored row, between two days in January 2026. */
export function storedTally(
    row: Partial<StoredTrackTally>,
    plays = 1,
    first = 1,
    last = first,
): StoredTrackTally {
    return {
        trackId: null,
        trackTidalId: null,
        trackYtMusicId: null,
        ...span(plays, first, last),
        ...row,
    };
}

/** Plays of one deleted track, between two days in January 2026. */
export function goneTally(
    trackKey: string | null,
    overrides: Partial<GoneTrackTally> = {},
    plays = 1,
    first = 1,
    last = first,
): GoneTrackTally {
    return {
        source: "LIBRARY",
        trackKey,
        title: "Song",
        artist: "Artist",
        album: "Album",
        ...span(plays, first, last),
        ...overrides,
    };
}
