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
import {
    loadGenreCandidateIds,
    selectGenreIds,
} from "../libraryRadioGenreCandidates";

describe("genre candidate logging", () => {
    beforeEach(() => {
        logged.length = 0;
        queryRaw.mockResolvedValue([{ id: "t1" }]);
    });

    it.each([
        ["the station", () => selectGenreIds(prisma, "Private Dub", 5)],
        [
            "a saved choice with a corrupt cached pool",
            () => {
                redisGet.mockResolvedValue('{"corrupt":true}');
                return loadGenreCandidateIds(prisma, "private dub", 5);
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
