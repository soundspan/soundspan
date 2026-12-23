jest.mock("../../../config", () => ({
    config: { features: { federation: false } },
}));
jest.mock("../../../utils/db", () => ({ prisma: {} }));

import { randomTrackPages, type StationTrackRow } from "../stationLibrary";

/** Songs with ids `s0` to `s9` and random keys 0.0 to 0.9. */
const library = Array.from({ length: 10 }, (_, index) => ({
    random: index / 10,
    row: {
        id: `s${index}`,
        origin: index === 0 ? "FEDERATED" : "LOCAL",
        arousal: index / 10,
        mappings: [],
        album: { artist: { name: "Björk" } },
    } as unknown as StationTrackRow,
}));

/** Walk the library from a random point and collect the ids of each page. */
async function walk(pivot: number, size: number, maxPages: number) {
    const pages: string[][] = [];
    const candidates = [];
    const walker = randomTrackPages(
        {},
        { size, maxPages, lane: "fresh" },
        () => pivot,
        async (_where, { gte, lt }, take, after) => {
            const range = library.filter(
                ({ random }) =>
                    random >= Number(gte ?? 0) && random < Number(lt ?? 1),
            );
            const start = range.findIndex(({ row }) => row.id === after) + 1;
            return range.slice(start, start + take).map(({ row }) => row);
        },
    );
    for await (const page of walker) {
        pages.push(page.map(({ id }) => id));
        candidates.push(...page);
    }
    return { pages, candidates };
}

it("reads every song once, around the end of the random order", async () => {
    const { pages } = await walk(0.7, 2, 99);
    expect(pages).toEqual([
        ["s7", "s8"],
        ["s9"],
        ["s0", "s1"],
        ["s2", "s3"],
        ["s4", "s5"],
        ["s6"],
    ]);
});

it("stops at the page limit", async () => {
    expect((await walk(0.7, 2, 3)).pages).toHaveLength(3);
});

it("describes songs with their source, artist and energy", async () => {
    const { candidates } = await walk(0, 10, 1);
    expect(candidates[0]).toMatchObject({ id: "s0", source: "peer" });
    expect(candidates[5]).toMatchObject({
        id: "s5",
        source: "local",
        artistKey: "bjork",
        lane: "fresh",
        energy: 0.5,
    });
});
