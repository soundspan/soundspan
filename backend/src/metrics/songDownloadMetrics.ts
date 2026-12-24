import { Counter, type Registry } from "prom-client";

/** Closed result vocabulary for queued song download attempts. */
export const SONG_DOWNLOAD_OUTCOMES = [
    "completed",
    "failed",
    "retried",
] as const;

/** Final or retry outcome for one song download queue attempt. */
export type SongDownloadOutcome = (typeof SONG_DOWNLOAD_OUTCOMES)[number];

/** Create song download queue metrics in the provided registry. */
export function createSongDownloadMetrics(registry: Registry) {
    return {
        downloads: new Counter({
            name: "soundspan_song_downloads_total",
            help: "Song download queue attempts by outcome",
            labelNames: ["outcome"] as const,
            registers: [registry],
        }),
    };
}
