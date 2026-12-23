jest.mock("../../../config", () => ({
    config: { features: { federation: false } },
}));
jest.mock("../../../utils/db", () => ({ prisma: {} }));

import {
    nextStationTracks,
    StationSourcesUnavailableError,
    type StationDependencies,
} from "../personalStation";
import type { StationPoolInput } from "../stationPool";
import { selectStationTracks } from "../stationRanker";
import type { StationCandidate } from "../stationTypes";
import { NOW, song, songs } from "./stationFixtures";

/** A station whose stores hold the given candidates. */
function createStation(
    candidates: StationCandidate[],
    overrides: Partial<StationDependencies> = {},
) {
    const reports = {
        refills: [] as [string, string][],
        duplicates: [] as number[],
        failures: [] as string[],
    };
    const poolInputs: StationPoolInput[] = [];
    const dependencies: StationDependencies = {
        now: () => NOW,
        rng: () => 0.5,
        loadTuning: async () => ({
            familiarity: 50,
            energy: null,
            sources: "ALL",
        }),
        loadDislikedTrackIds: async () => ["disliked"],
        loadHistory: async () => ({ served: [], plays: [] }),
        buildPool: async (input) => {
            poolInputs.push(input);
            return {
                candidates,
                payloads: new Map([["tidal:1", { id: "tidal:1" }]]),
                suppressedIds: new Set(["copy"]),
                recordings: { resolve: async (rows) => [...rows] },
            };
        },
        rank: selectStationTracks,
        loadPlayableTracks: async (ids) => ids.map((id) => ({ id })),
        recordRefill: (outcome, relaxation) =>
            void reports.refills.push([outcome, relaxation]),
        recordDuplicates: (count) => void reports.duplicates.push(count),
        recordSourceFailure: (source) => void reports.failures.push(source),
        ...overrides,
    };
    const next = (limit = 3) =>
        nextStationTracks(
            "alice",
            {
                limit,
                recentTracks: [
                    { source: "library", id: "queued" },
                    { source: "tidal", id: "9" },
                ],
                recentArtists: ["Björk"],
            },
            dependencies,
        );
    return { next, reports, poolInputs, dependencies };
}
const idsOf = (tracks: object[]) =>
    (tracks as { id: string }[]).map(({ id }) => id);

/** A pool read during which the provider source fails. */
const failingPool =
    (candidates: StationCandidate[]): StationDependencies["buildPool"] =>
    async (input) => {
        input.onSourceFailure("providers");
        return {
            candidates,
            payloads: new Map(),
            suppressedIds: new Set(),
            recordings: { resolve: async (rows) => [...rows] },
        };
    };

it("serves a ranked batch with its source setting and reports it", async () => {
    const { next, reports } = createStation(songs("s", 9));
    const batch = await next();
    expect(batch.tracks).toHaveLength(3);
    expect(batch).toMatchObject({ exhausted: false, sources: "ALL" });
    expect(reports.refills).toEqual([["served", "strict"]]);
    expect(reports.duplicates).toEqual([1]);
});

it("keeps play order across library and provider songs", async () => {
    const order = [song("b"), song("tidal:1"), song("a"), song("b")];
    const loadPlayableTracks = jest.fn(async (ids: string[]) =>
        [...ids].reverse().map((id) => ({ id })),
    );
    const { next } = createStation(order, {
        rank: () => ({ tracks: order, relaxation: "repeats" }),
        loadPlayableTracks,
    });
    expect(idsOf((await next(4)).tracks)).toEqual(["b", "tidal:1", "a", "b"]);
    expect(loadPlayableTracks).toHaveBeenCalledWith(["b", "a"]);
});

it("skips a selected song that left the library meanwhile", async () => {
    const { next } = createStation([song("gone"), song("here")], {
        loadPlayableTracks: async () => [{ id: "here" }],
    });
    expect(idsOf((await next(2)).tracks)).toEqual(["here"]);
});

it("reads the pool for the listener, the queue and the last 24 hours", async () => {
    const { next, poolInputs } = createStation(songs("s", 9));
    await next();
    const { scope } = poolInputs[0];
    expect(scope).toMatchObject({ userId: "alice", sources: "ALL" });
    const predicates = JSON.stringify(scope.open);
    expect(predicates).toContain('"notIn":["queued"]');
    expect(predicates).toContain('"notIn":["disliked"]');
    expect(predicates).toContain("2026-01-09T12:00:00.000Z");
    expect(JSON.stringify(scope.allowed)).not.toContain("queued");
});

it("serves the diverse baseline when ranking throws", async () => {
    const { next, reports } = createStation(songs("s", 9), {
        rank: () => {
            throw new Error("broken ranker");
        },
    });
    expect((await next()).tracks).toHaveLength(3);
    expect(reports.refills).toEqual([["baseline", "strict"]]);
});

it("reports exhaustion when every source answered without a song", async () => {
    const { next, reports } = createStation([]);
    expect(await next()).toMatchObject({ tracks: [], exhausted: true });
    expect(reports.refills).toEqual([["exhausted", "repeats"]]);
});

describe("a failed source", () => {
    it("is a retryable failure when nothing else can play", async () => {
        const { next, reports } = createStation([], {
            buildPool: failingPool([]),
        });
        await expect(next()).rejects.toBeInstanceOf(
            StationSourcesUnavailableError,
        );
        expect(reports.failures).toEqual(["providers"]);
        expect(reports.refills).toEqual([["failed", "none"]]);
    });

    it("does not stop a station that has other songs", async () => {
        const { next, reports } = createStation([], {
            buildPool: failingPool(songs("s", 9)),
        });
        expect((await next()).tracks).toHaveLength(3);
        expect(reports.failures).toEqual(["providers"]);
        expect(reports.refills).toEqual([["served", "strict"]]);
    });
});

it("counts a refill that cannot read the listener's data as failed", async () => {
    const { next, reports } = createStation(songs("s", 9), {
        loadHistory: async () => {
            throw new Error("database down");
        },
    });
    await expect(next()).rejects.toThrow("database down");
    expect(reports.refills).toEqual([["failed", "none"]]);
});
