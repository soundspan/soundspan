jest.mock("../../../config", () => ({
    config: { features: { federation: false } },
}));
jest.mock("../../../utils/db", () => ({ prisma: {} }));

import {
    buildStationPool,
    type StationPoolInput,
    type StationPoolReaders,
} from "../stationPool";
import type { StationCandidate, StationHistory } from "../stationTypes";
import { song, songs } from "./stationFixtures";

const OPEN = { id: { not: "open" } };
const ALLOWED = { id: { not: "allowed" } };
const idsOf = (tracks: { id: string }[]) => tracks.map(({ id }) => id);

/** Readers of a library whose lanes and random pages hold the given songs. */
function createReaders(overrides: Partial<StationPoolReaders> = {}) {
    const readers: StationPoolReaders = {
        liked: async () => [],
        mostPlayed: async () => [],
        recent: async () => [],
        taste: async () => [],
        unplayed: async () => [],
        leastPlayed: async () => [],
        providers: async () => ({ candidates: [], payloads: new Map() }),
        randomPages: async function* () {},
        createResolver: () => ({ resolve: async (rows) => [...rows] }),
        withoutDisliked: async (_userId, rows) => [...rows],
        ...overrides,
    };
    return { readers };
}
/** Random pages that differ for unheard and for all allowed songs. */
const pagesOf = (
    open: StationCandidate[][],
    allowed: StationCandidate[][],
    seen: string[],
): StationPoolReaders["randomPages"] =>
    async function* (where) {
        const kind = where === OPEN ? "open" : "allowed";
        for (const page of kind === "open" ? open : allowed) {
            seen.push(kind);
            yield page;
        }
    };

function build(
    readers: StationPoolReaders,
    fields: Partial<StationPoolInput> & { sources?: "LIBRARY" | "ALL" } = {},
) {
    const { sources = "LIBRARY", ...input } = fields;
    return buildStationPool(
        {
            scope: { userId: "alice", sources, open: OPEN, allowed: ALLOWED },
            history: { served: [], plays: [] },
            limit: 2,
            rng: () => 0.5,
            onSourceFailure: () => {},
            ...input,
        },
        readers,
    );
}
const served = (...ids: string[]): StationHistory => ({
    served: ids.map((id) => [`track:${id}`]),
    plays: [],
});

describe("lanes", () => {
    it("mixes every lane and keeps one copy of a song", async () => {
        const { readers } = createReaders({
            liked: async () => [song("both", { lane: "familiar" })],
            mostPlayed: async () => [song("most", { lane: "familiar" })],
            recent: async () => [song("recent", { lane: "familiar" })],
            taste: async () => [song("taste", { lane: "familiar" })],
            unplayed: async () => [song("both"), song("new")],
            leastPlayed: async () => [song("least")],
        });
        const { candidates } = await build(readers, { limit: 1 });
        expect(idsOf(candidates).sort()).toEqual([
            "both",
            "least",
            "most",
            "new",
            "recent",
            "taste",
        ]);
        expect(candidates.find(({ id }) => id === "both")?.lane).toBe(
            "familiar",
        );
    });

    it("asks for at most 400 candidates over all lanes", async () => {
        const asked: number[] = [];
        const lane = async (_scope: unknown, take: number) => {
            asked.push(take);
            return [];
        };
        const { readers } = createReaders({
            liked: lane,
            mostPlayed: lane,
            recent: lane,
            taste: lane,
            unplayed: lane,
            leastPlayed: lane,
            providers: async (_userId, _recent, take) => {
                asked.push(take);
                return { candidates: [], payloads: new Map() };
            },
        });
        await build(readers, { sources: "ALL" });
        expect(asked).toHaveLength(7);
        expect(asked.reduce((sum, take) => sum + take, 0)).toBe(400);
    });

    it("reads provider songs only when all sources are allowed", async () => {
        const liked = song("tidal:1", { source: "tidal" });
        const providers = jest.fn(async () => ({
            candidates: [liked],
            payloads: new Map([["tidal:1", { id: "tidal:1" }]]),
        }));
        const { readers } = createReaders({ providers });
        expect((await build(readers)).candidates).toEqual([]);
        expect(providers).not.toHaveBeenCalled();
        const pool = await build(readers, { sources: "ALL" });
        expect(idsOf(pool.candidates)).toEqual(["tidal:1"]);
        expect(pool.payloads.get("tidal:1")).toEqual({ id: "tidal:1" });
    });

    it.each(["taste", "providers"] as const)(
        "goes on without %s when that read fails",
        async (source) => {
            const onSourceFailure = jest.fn();
            const { readers } = createReaders({
                unplayed: async () => songs("s", 8),
                [source]: async () => {
                    throw new Error("synthetic");
                },
            });
            const { candidates } = await build(readers, {
                sources: "ALL",
                onSourceFailure,
            });
            expect(candidates).toHaveLength(8);
            expect(onSourceFailure.mock.calls).toEqual([[source]]);
        },
    );

    it("does not hide a failed library read", async () => {
        const { readers } = createReaders({
            liked: async () => {
                throw new Error("database down");
            },
        });
        await expect(build(readers)).rejects.toThrow("database down");
    });
});

describe("enough usable songs", () => {
    const run = async (
        lane: StationCandidate[],
        fields: Parameters<typeof build>[1],
        open: StationCandidate[][] = [],
        allowed: StationCandidate[][] = [],
        overrides: Partial<StationPoolReaders> = {},
    ) => {
        const seen: string[] = [];
        const { readers } = createReaders({
            unplayed: async () => lane,
            randomPages: pagesOf(open, allowed, seen),
            ...overrides,
        });
        const pool = await build(readers, fields);
        return { seen, ids: idsOf(pool.candidates) };
    };

    it("reads no random page when each place has four songs", async () => {
        const { seen, ids } = await run(songs("s", 8), {}, [songs("x", 1)]);
        expect(seen).toEqual([]);
        expect(ids).toHaveLength(8);
    });

    it("does not count served songs, and stops once it has enough", async () => {
        const { seen, ids } = await run(
            songs("s", 8),
            { history: served("s0", "s1", "s2") },
            [songs("x", 2), songs("y", 2), songs("z", 2)],
        );
        // Five usable songs, then seven, then nine of the wanted eight.
        expect(seen).toEqual(["open", "open"]);
        expect(ids).toHaveLength(12);
    });

    it("does not count recently played songs either", async () => {
        const { seen } = await run(
            songs("s", 8),
            {
                history: {
                    served: [],
                    plays: [{ keys: ["track:s0"], playedAt: 0 }],
                },
            },
            [songs("x", 1)],
        );
        expect(seen).toEqual(["open"]);
    });

    it("adds heard songs only when a batch cannot be filled", async () => {
        const heard = [songs("heard", 3)];
        const enough = await run(songs("s", 2), {}, [], heard);
        expect(enough.seen).toEqual([]);
        const short = await run(songs("s", 1), {}, [], heard);
        expect(short.seen).toEqual(["allowed"]);
        expect(short.ids).toEqual(["s0", "heard0", "heard1", "heard2"]);
    });

    it("drops disliked songs of every page before it counts", async () => {
        const { seen, ids } = await run(
            songs("bad", 8),
            {},
            [songs("bad", 9), songs("good", 8)],
            [],
            {
                withoutDisliked: async (_userId, rows) =>
                    rows.filter(({ id }) => !id.startsWith("bad")),
            },
        );
        expect(seen).toEqual(["open", "open"]);
        expect(ids.every((id) => id.startsWith("good"))).toBe(true);
    });

    it("never holds more than 400 candidates", async () => {
        const { ids } = await run(songs("s", 1), { limit: 200 }, [
            songs("x", 300),
            songs("y", 300),
        ]);
        expect(ids).toHaveLength(400);
    });
});

it("merges copies that only the resolver knows, and names the extra one", async () => {
    const { readers } = createReaders({
        unplayed: async () => [song("peer", { source: "peer" }), song("local")],
        createResolver: () => ({
            resolve: async (rows) =>
                rows.map((row) => ({ ...row, keys: [...row.keys, "mbid:m"] })),
        }),
    });
    const pool = await build(readers);
    expect(idsOf(pool.candidates)).toEqual(["local"]);
    expect([...pool.suppressedIds]).toEqual(["peer"]);
});
