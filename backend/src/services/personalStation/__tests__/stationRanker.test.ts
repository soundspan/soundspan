import { selectBaselineTracks } from "../stationBaseline";
import { rankWithFallback } from "../stationPolicy";
import { selectStationTracks } from "../stationRanker";
import type { StationCandidate } from "../stationTypes";
import { played, selection, song, songs } from "./stationFixtures";

const idsOf = (tracks: readonly StationCandidate[]) =>
    tracks.map((track) => track.id);
const countLane = (
    tracks: readonly StationCandidate[],
    lane: StationCandidate["lane"],
) => tracks.filter((track) => track.lane === lane).length;
const sorted = (values: string[]) => [...values].sort();

describe("familiarity", () => {
    const candidates = [
        ...songs("known", 60, { lane: "familiar" }),
        ...songs("new", 60),
    ];

    it.each([
        [0, 0],
        [30, 3],
        [50, 5],
        [100, 10],
    ])("at %i%% gives %i familiar songs in ten", (familiarity, expected) => {
        const { tracks } = selectStationTracks(
            selection({
                candidates,
                tuning: { familiarity, energy: null, sources: "LIBRARY" },
            }),
        );
        expect(tracks).toHaveLength(10);
        // The random start of the mix can move one place between batches.
        expect(
            Math.abs(countLane(tracks, "familiar") - expected),
        ).toBeLessThanOrEqual(familiarity % 100 === 0 ? 0 : 1);
    });

    it("fills a batch from the other lane when one runs out", () => {
        const { tracks, relaxation } = selectStationTracks(
            selection({
                candidates: [
                    ...songs("known", 2, { lane: "familiar" }),
                    ...songs("new", 20),
                ],
                tuning: { familiarity: 100, energy: null, sources: "LIBRARY" },
            }),
        );
        expect(countLane(tracks, "familiar")).toBe(2);
        expect(tracks).toHaveLength(10);
        expect(relaxation).toBe("strict");
    });
});

describe("energy", () => {
    const calm = songs("calm", 20, { energy: 0.1 });
    const loud = songs("loud", 20, { energy: 0.9 });
    const unknown = songs("unknown", 20, { energy: null });
    const pick = (energy: number | null, candidates: StationCandidate[]) =>
        idsOf(
            selectStationTracks(
                selection({
                    candidates,
                    tuning: { familiarity: 50, energy, sources: "LIBRARY" },
                }),
            ).tracks,
        );

    it("prefers songs near the chosen energy", () => {
        expect(
            pick(0, [...loud, ...calm]).every((id) => id.startsWith("calm")),
        ).toBe(true);
        expect(
            pick(100, [...calm, ...loud]).every((id) => id.startsWith("loud")),
        ).toBe(true);
    });

    it("ranks a song without analysis behind a match and ahead of a mismatch", () => {
        expect(
            pick(0, [...unknown, ...calm]).every((id) => id.startsWith("calm")),
        ).toBe(true);
        expect(
            pick(0, [...loud, ...unknown]).every((id) =>
                id.startsWith("unknown"),
            ),
        ).toBe(true);
    });

    it("does not hold missing analysis against a song when any energy is fine", () => {
        const chosen = pick(null, [...unknown, ...calm]);
        expect(chosen.some((id) => id.startsWith("unknown"))).toBe(true);
    });
});

describe("artist cap", () => {
    it("counts artists from before the refill boundary", () => {
        const candidates = [
            ...songs("a", 5, { artistKey: "a" }),
            ...songs("b", 5, { artistKey: "b" }),
            ...songs("other", 20),
        ];
        const { tracks, relaxation } = selectStationTracks(
            selection({ candidates, recentArtists: ["a", "x", "a", "b"] }),
        );
        const by = (artist: string) =>
            tracks.filter((track) => track.artistKey === artist).length;
        expect(by("a")).toBe(0);
        expect(by("b")).toBeLessThanOrEqual(1);
        expect(relaxation).toBe("strict");
    });

    it("forgets artists that are further back than the window", () => {
        const recentArtists = [
            "a",
            "a",
            ...Array.from({ length: 20 }, (_, index) => `x${index}`),
        ];
        const { tracks, relaxation } = selectStationTracks(
            selection({
                candidates: songs("a", 2, { artistKey: "a" }),
                recentArtists,
                limit: 2,
            }),
        );
        expect(tracks).toHaveLength(2);
        expect(relaxation).toBe("strict");
    });

    it("does not start a batch with the artist that played last", () => {
        for (let seed = 1; seed <= 20; seed += 1) {
            const { tracks } = selectStationTracks(
                selection(
                    {
                        candidates: [
                            song("a1", { artistKey: "a" }),
                            song("b1", { artistKey: "b" }),
                            song("c1", { artistKey: "c" }),
                        ],
                        recentArtists: ["a"],
                        limit: 3,
                    },
                    seed,
                ),
            );
            expect(tracks[0].artistKey).not.toBe("a");
        }
    });
});

describe("relaxation order", () => {
    const run = (fields: Parameters<typeof selection>[0], limit: number) => {
        const result = selectStationTracks(selection({ ...fields, limit }));
        return { ...result, ids: sorted(idsOf(result.tracks)) };
    };

    it("first leaves out queued songs and everything played in 24 hours", () => {
        const result = run(
            {
                candidates: songs("s", 6),
                history: {
                    served: [["track:s0"]],
                    plays: [played("s1", 1), played("s2", 23)],
                },
            },
            3,
        );
        expect(result.ids).toEqual(["s3", "s4", "s5"]);
        expect(result.relaxation).toBe("strict");
    });

    it("then allows plays older than four hours, before a third song of an artist", () => {
        const result = run(
            {
                candidates: [
                    ...songs("a", 3, { artistKey: "a" }),
                    song("b"),
                    song("c"),
                ],
                history: {
                    served: [],
                    plays: [played("c", 3), played("b", 5)],
                },
            },
            3,
        );
        expect(result.ids).toContain("b");
        expect(result.ids).not.toContain("c");
        expect(result.relaxation).toBe("recent_plays");
    });

    it("then loosens the artist cap instead of repeating a song", () => {
        const result = run(
            {
                candidates: [...songs("a", 5, { artistKey: "a" }), song("b")],
                history: { served: [["track:b"]], plays: [] },
            },
            5,
        );
        expect(result.ids).toEqual(["a0", "a1", "a2", "a3", "a4"]);
        expect(result.relaxation).toBe("artist_cap");
    });

    it("then repeats, but never the most recent half of the pool", () => {
        const served = ["s0", "s1", "s2", "s3"].map((id) => [`track:${id}`]);
        const result = run(
            {
                candidates: songs("s", 4),
                history: { served, plays: [] },
            },
            2,
        );
        expect(result.ids).toEqual(["s0", "s1"]);
        expect(result.relaxation).toBe("repeats");
    });

    it("keeps the newest 20 songs out of a larger pool", () => {
        const served = songs("s", 60).map((track) => track.keys);
        const result = run(
            {
                candidates: songs("s", 60),
                history: { served, plays: [] },
            },
            25,
        );
        const newest = songs("s", 60).slice(-20);
        const repeated = newest.filter(({ id }) => result.ids.includes(id));
        expect(result.ids).toHaveLength(25);
        expect(repeated).toEqual([]);
    });

    it("repeats the songs heard longest ago first", () => {
        const served = songs("s", 40).map((track) => track.keys);
        const result = run(
            {
                candidates: songs("s", 40),
                history: { served, plays: [] },
            },
            10,
        );
        expect(result.ids).toEqual(sorted(idsOf(songs("s", 10))));
    });

    it("fills whole batches from a tiny pool without a song twice in a row", () => {
        const { tracks } = selectStationTracks(
            selection({ candidates: songs("s", 3), limit: 25 }),
        );
        expect(tracks).toHaveLength(25);
        const adjacent = tracks.filter(
            (track, index) => track.id === tracks[index + 1]?.id,
        );
        expect(adjacent).toEqual([]);
    });

    it("keeps playing the only song and stops with nothing", () => {
        const single = selectStationTracks(
            selection({ candidates: songs("s", 1), limit: 3 }),
        );
        expect(idsOf(single.tracks)).toEqual(["s0", "s0", "s0"]);
        expect(selectStationTracks(selection({})).tracks).toEqual([]);
    });
});

describe("baseline", () => {
    const candidates = [
        ...songs("a", 40, { artistKey: "a" }),
        ...songs("other", 20),
    ];

    it("serves a diverse batch when the ranker throws", () => {
        const result = rankWithFallback(selection({ candidates }), () => {
            throw new Error("broken ranker");
        });
        const dominant = result.tracks.filter(
            (track) => track.artistKey === "a",
        );
        expect(result.outcome).toBe("baseline");
        expect(result.tracks).toHaveLength(10);
        expect(dominant.length).toBeLessThanOrEqual(3);
    });

    it("prefers unheard songs and repeats only when they run out", () => {
        const history = { served: [["track:s0"]], plays: [played("s1", 2)] };
        const pick = (limit: number) =>
            selectBaselineTracks(
                selection({ candidates: songs("s", 4), history, limit }),
            );
        expect(sorted(idsOf(pick(2).tracks))).toEqual(["s2", "s3"]);
        expect(pick(3).tracks).toHaveLength(3);
        expect(pick(3).relaxation).toBe("repeats");
    });
});
