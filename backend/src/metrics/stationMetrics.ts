import { Counter, Histogram, type Registry } from "prom-client";

/** Closed result vocabulary of one station refill. */
export const STATION_REFILL_OUTCOMES = [
    "served",
    "baseline",
    "exhausted",
    "failed",
] as const;
export type StationRefillOutcome = (typeof STATION_REFILL_OUTCOMES)[number];

/** Closed relaxation vocabulary. `none` means that no level was reached. */
export type StationRefillRelaxation =
    "strict" | "recent_plays" | "artist_cap" | "repeats" | "none";

/** Optional candidate reads that can fail on their own. */
export type StationFailedSource = "taste" | "providers";

/** Prometheus instruments of the personal station. No listener labels. */
export interface StationMetrics {
    recordRefill(
        outcome: StationRefillOutcome,
        relaxation: StationRefillRelaxation,
        seconds: number,
    ): void;
    recordSourceFailure(source: StationFailedSource): void;
    recordDuplicates(count: number): void;
}

/** Registers the personal station instruments with a process-local registry. */
export function createStationMetrics(registry: Registry): StationMetrics {
    const registers = [registry];
    const duration = new Histogram({
        name: "soundspan_station_refill_duration_seconds",
        help: "Personal station refill duration, failures included.",
        buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
        registers,
    });
    const refills = new Counter({
        name: "soundspan_station_refills_total",
        help: "Personal station refills by outcome and relaxation level.",
        labelNames: ["outcome", "relaxation"] as const,
        registers,
    });
    const exhausted = new Counter({
        name: "soundspan_station_pools_exhausted_total",
        help: "Personal station refills that found no eligible track.",
        registers,
    });
    const sourceFailures = new Counter({
        name: "soundspan_station_source_failures_total",
        help: "Personal station candidate reads that failed by source.",
        labelNames: ["source"] as const,
        registers,
    });
    const duplicates = new Counter({
        name: "soundspan_station_duplicates_suppressed_total",
        help: "Copies of a recording left out of personal station pools.",
        registers,
    });
    return {
        recordRefill(outcome, relaxation, seconds) {
            duration.observe(seconds);
            refills.inc({ outcome, relaxation });
            if (outcome === "exhausted") exhausted.inc();
        },
        recordSourceFailure: (source) => sourceFailures.inc({ source }),
        recordDuplicates: (count) => duplicates.inc(count),
    };
}
