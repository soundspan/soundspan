/** Shared types and limits of the personal station. No I/O. */

/** Which music a station may play. */
export const STATION_SOURCE_VALUES = ["LIBRARY", "ALL"] as const;
export type StationSourceMode = (typeof STATION_SOURCE_VALUES)[number];

/** One listener's tuning. */
export interface StationTuning {
    /** 0 plays only discoveries and 100 plays only familiar songs. */
    familiarity: number;
    /** 0 is calm and 100 is energetic. Null means any energy. */
    energy: number | null;
    sources: StationSourceMode;
}

/** Tuning of a listener who never changed it. */
export const DEFAULT_STATION_TUNING: StationTuning = {
    familiarity: 50,
    energy: null,
    sources: "LIBRARY",
};

/** Most candidates that one refill ranks. */
export const STATION_POOL_LIMIT = 400;
/** Most tracks that one refill returns. */
export const STATION_BATCH_LIMIT = 25;
/** Most queue items that a client can report. */
export const STATION_RECENT_TRACK_LIMIT = 200;
/** Most recent artists that a client can report. */
export const STATION_RECENT_ARTIST_LIMIT = 50;

/** Where the stream of a candidate comes from. */
export type StationTrackSource = "local" | "peer" | "tidal" | "youtube";

/** One song that the station could play next. */
export interface StationCandidate {
    /** Player track id: a library id, `tidal:<id>` or `yt:<id>`. */
    id: string;
    /** Every known identity of the recording. Copies share at least one. */
    keys: string[];
    /** Normalized artist name. Empty when the artist is unknown. */
    artistKey: string;
    source: StationTrackSource;
    /** Familiar songs were liked, played or picked by the listener. */
    lane: "familiar" | "fresh";
    /** Energy from 0 to 1. Null when the track has no analysis. */
    energy: number | null;
}

/** What the listener heard or already has in the queue. */
export interface StationHistory {
    /** Recordings reported by the player, oldest first. */
    served: string[][];
    /** Recordings played recently on any device, newest first. */
    plays: { keys: string[]; playedAt: number }[];
}

/** How far the station had to loosen its rules to fill a batch. */
export const STATION_RELAXATIONS = [
    "strict",
    "recent_plays",
    "artist_cap",
    "repeats",
] as const;
export type StationRelaxation = (typeof STATION_RELAXATIONS)[number];

/** Inputs shared by the ranker and the baseline. */
export interface StationSelectionInput {
    /** Playable candidates without disliked recordings or known copies. */
    candidates: readonly StationCandidate[];
    tuning: StationTuning;
    limit: number;
    /** Normalized artist names in play order, newest last. */
    recentArtists: readonly string[];
    history: StationHistory;
    now: number;
    rng: () => number;
}

/** Selected tracks in play order. Repeats can contain one track twice. */
export interface StationSelection {
    tracks: StationCandidate[];
    relaxation: StationRelaxation;
}
