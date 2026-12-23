import { Registry } from "prom-client";
import { createStationMetrics } from "../stationMetrics";

describe("createStationMetrics", () => {
    it("records refills, failures, copies and exhausted pools", async () => {
        const registry = new Registry();
        const metrics = createStationMetrics(registry);

        metrics.recordRefill("served", "strict", 0.2);
        metrics.recordRefill("exhausted", "repeats", 0.1);
        metrics.recordRefill("failed", "none", 3);
        metrics.recordSourceFailure("providers");
        metrics.recordDuplicates(4);

        const output = await registry.metrics();
        for (const line of [
            "soundspan_station_refill_duration_seconds_count 3",
            'soundspan_station_refills_total{outcome="served",relaxation="strict"} 1',
            'soundspan_station_refills_total{outcome="failed",relaxation="none"} 1',
            "soundspan_station_pools_exhausted_total 1",
            'soundspan_station_source_failures_total{source="providers"} 1',
            "soundspan_station_duplicates_suppressed_total 4",
        ]) {
            expect(output).toContain(line);
        }
    });
});
