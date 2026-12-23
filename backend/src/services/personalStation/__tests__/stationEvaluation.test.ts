import { selectBaselineTracks } from "../stationBaseline";
import { selectStationTracks } from "../stationRanker";
import type { StationTuning } from "../stationTypes";
import { REPLAY_CATALOGS, replayWeek } from "./stationReplay";

/**
 * Rollout thresholds of the ranking policy. `docs/designs/personal-station.md`
 * lists the same values with the measured results.
 */
const NEUTRAL: StationTuning = {
    familiarity: 50,
    energy: null,
    sources: "LIBRARY",
};
const MAX_EXTRA_WEEKLY_REPEATS = 0.12;
const MIN_COVERAGE_OF_BASELINE = 0.75;
const MAX_ARTIST_PEAK = 0.2;

type CatalogName = keyof typeof REPLAY_CATALOGS;
const compare = (name: CatalogName, tuning = NEUTRAL) => ({
    ranker: replayWeek(selectStationTracks, REPLAY_CATALOGS[name], tuning),
    baseline: replayWeek(selectBaselineTracks, REPLAY_CATALOGS[name], tuning),
});

describe.each<CatalogName>(["sparse", "eclectic", "unanalyzed"])(
    "a week on the %s catalog",
    (name) => {
        const { ranker, baseline } = compare(name);

        it("fills every place without a repeat inside 24 hours", () => {
            expect(ranker.playableShare).toBe(1);
            expect(ranker.repeats1d).toBe(0);
        });

        it("stays close to the random baseline over the week", () => {
            expect(ranker.repeats7d).toBeLessThanOrEqual(
                baseline.repeats7d + MAX_EXTRA_WEEKLY_REPEATS,
            );
            expect(ranker.artistCoverage1d).toBeGreaterThanOrEqual(
                baseline.artistCoverage1d * MIN_COVERAGE_OF_BASELINE,
            );
        });

        it("keeps one artist from taking over", () => {
            expect(ranker.artistPeak).toBeLessThanOrEqual(MAX_ARTIST_PEAK);
        });
    },
);

it("keeps a tiny library going and no worse than the baseline", () => {
    const { ranker, baseline } = compare("tiny");
    expect(ranker.playableShare).toBe(1);
    expect(ranker.artistCoverage1d).toBe(1);
    expect(ranker.repeats1d).toBeLessThanOrEqual(baseline.repeats1d);
    expect(ranker.artistPeak).toBeLessThanOrEqual(baseline.artistPeak);
});

it("serves unanalyzed songs when an energy is set", () => {
    const { ranker } = compare("unanalyzed", { ...NEUTRAL, energy: 20 });
    expect(ranker.playableShare).toBe(1);
    expect(ranker.repeats1d).toBe(0);
});
