"use client";

import { createContext, useContext } from "react";
import { createMigratingStorageKey } from "./storage-migration";
import {
    LAST_PLAYBACK_STATE_SAVE_AT_KEY_SUFFIX,
    QUEUE_CLEARED_AT_KEY_SUFFIX,
} from "./playback-state-cadence";

/** Unowned playback has no safe fallback. Only output and display settings belong to the device. */
export function createPlaybackStorageKeys(userId: string | null | undefined) {
    const identified = typeof userId === "string" && userId.trim().length > 0;
    const key = (name: string) =>
        identified
            ? createMigratingStorageKey("playback:" + userId + ":" + name)
            : null;
    return {
        CURRENT_TRACK: key("current_track"),
        CURRENT_AUDIOBOOK: key("current_audiobook"),
        CURRENT_PODCAST: key("current_podcast"),
        PLAYBACK_TYPE: key("playback_type"),
        QUEUE: key("queue"),
        LAST_HEARD: key("last_heard"),
        CURRENT_INDEX: key("current_index"),
        IS_SHUFFLE: key("is_shuffle"),
        SHUFFLE_INDICES: key("shuffle_indices"),
        LOUDNESS: key("loudness"),
        REPEAT_MODE: key("repeat_mode"),
        IS_PLAYING: key("is_playing"),
        CURRENT_TIME: key("current_time"),
        CURRENT_TIME_TRACK_ID: key("current_time_track_id"),
        LAST_PLAYBACK_STATE_SAVE_AT: key(
            LAST_PLAYBACK_STATE_SAVE_AT_KEY_SUFFIX,
        ),
        QUEUE_CLEARED_AT: key(QUEUE_CLEARED_AT_KEY_SUFFIX),
        STATION_SESSION: key("station_session"),
        PLAYER_MODE: createMigratingStorageKey("player_mode"),
        VOLUME: createMigratingStorageKey("volume"),
        IS_MUTED: createMigratingStorageKey("muted"),
    } as const;
}

/** Stable keys shared by the queue, transport and playback engine for one listener. */
export type PlaybackStorageKeys = ReturnType<typeof createPlaybackStorageKeys>;

/** The session guard belongs to the mounted user, including across delayed callbacks. */
export const PlaybackStorageContext = createContext({
    keys: createPlaybackStorageKeys(null),
    isCurrent: (): boolean => false,
    clearRemote: async (): Promise<boolean> => false,
});

/** Get the account boundary without subscribing to the playback clock. */
export function usePlaybackStorage() {
    return useContext(PlaybackStorageContext);
}
