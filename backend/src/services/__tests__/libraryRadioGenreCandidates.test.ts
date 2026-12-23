const queryRaw = jest.fn();
const redisGet = jest.fn();
const logged: unknown[][] = [];
const record = (...args: unknown[]) => logged.push(args);
const mockLogger = {
    child: () => mockLogger,
    debug: record,
    info: record,
    warn: record,
    error: record,
};

jest.mock("../../utils/logger", () => ({ logger: mockLogger }));
jest.mock("../../utils/db", () => ({ prisma: { $queryRaw: queryRaw } }));
jest.mock("../../utils/redis", () => ({
    redisClient: { get: redisGet, setEx: jest.fn() },
}));
jest.mock("../searchCacheVersion", () => ({
    getSearchCacheVersion: async () => 1,
}));
jest.mock("../hybridSimilarity", () => ({ findSimilarTracks: jest.fn() }));

import { prisma } from "../../utils/db";
import { loadRadioIdCandidatePool } from "../libraryRadioCache";
import { selectGenreIds } from "../libraryRadioGenreCandidates";

describe("genre candidate logging", () => {
    beforeEach(() => {
        logged.length = 0;
        queryRaw.mockResolvedValue([{ id: "t1" }]);
    });

    it.each([
        ["the station", () => selectGenreIds(prisma, "Private Dub", 5)],
        [
            "a station with a corrupt cached pool",
            () => {
                redisGet.mockResolvedValue('{"corrupt":true}');
                return loadRadioIdCandidatePool(
                    "genre:private dub:5",
                    async () => ["t1"],
                );
            },
        ],
    ])("never logs the genre for %s", async (_caller, select) => {
        expect(await select()).toEqual(["t1"]);
        expect(logged.length).toBeGreaterThan(0);
        expect(decodeURIComponent(JSON.stringify(logged))).not.toMatch(
            /private/i,
        );
    });
});

describe("genre candidate sufficiency", () => {
    const tagged = ["t1", "t2"].map((id) => ({ id }));
    beforeEach(() => {
        queryRaw.mockReset();
        queryRaw
            .mockResolvedValueOnce(tagged)
            .mockResolvedValue([{ id: "a1" }]);
    });

    it("stops a station at enough tagged tracks", async () => {
        expect(await selectGenreIds(prisma, "dub", 2)).toEqual(["t1", "t2"]);
        expect(queryRaw).toHaveBeenCalledTimes(1);
    });

    it("lets the caller ask for the artist-level tracks as well", async () => {
        const ids = await selectGenreIds(
            prisma,
            "dub",
            2,
            undefined,
            () => false,
        );
        expect(ids).toEqual(["t1", "t2", "a1"]);
    });
});
