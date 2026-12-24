import { Counter, type Registry } from "prom-client";

/** Closed provider vocabulary for automatic song saving. */
export const SONG_SAVE_PROVIDERS = ["tidal", "youtube"] as const;

/** Provider of a finished play that soundspan can save. */
export type SongSaveProvider = (typeof SONG_SAVE_PROVIDERS)[number];

/** Closed result vocabulary for the decision about one finished play. */
export const SONG_SAVE_OUTCOMES = [
    "saved",
    "upgrade",
    "disabled",
    "no_metadata",
    "already_saved",
    "recently_failed",
    "declined",
    "daily_cap",
    "in_library",
    "not_a_song",
    "no_admin",
    "already_saving",
    "error",
] as const;

/** Result of the decision about one finished play. */
export type SongSaveOutcome = (typeof SONG_SAVE_OUTCOMES)[number];

/** Create the song-save decision counter in the provided registry. */
export function createSongSaveMetrics(registry: Registry) {
    return {
        decisions: new Counter({
            name: "soundspan_song_save_decisions_total",
            help: "Decisions about saving finished provider plays by outcome",
            labelNames: ["provider", "outcome"] as const,
            registers: [registry],
        }),
    };
}
