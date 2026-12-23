import type { CopyPlays, RecordingCopy } from "../recordingCopy";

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
