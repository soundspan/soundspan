const mockAdd = jest.fn();
const mockAddBulk = jest.fn();
const mockSet = jest.fn();
const mockPrune = jest.fn();
const mockGroupBy = jest.fn();
const mockWarn = jest.fn();

jest.mock("../../../workers/queues", () => ({
    releaseLookupQueue: { add: mockAdd, addBulk: mockAddBulk },
}));
jest.mock("../../../utils/redis", () => ({ redisClient: { set: mockSet } }));
jest.mock("../../../utils/db", () => ({
    prisma: { play: { groupBy: mockGroupBy } },
}));
jest.mock("../../../utils/logger", () => ({
    logger: { child: () => ({ warn: mockWarn }) },
}));
jest.mock("../recentReleases", () => ({ pruneReleases: mockPrune }));

import {
    queueReleaseLookups,
    requestReleaseLookup,
} from "../releaseLookupJobs";

describe("requestReleaseLookup", () => {
    beforeEach(() => jest.resetAllMocks());

    it("queues one job per listener and pause", async () => {
        mockSet.mockResolvedValueOnce("OK").mockResolvedValueOnce(null);
        await requestReleaseLookup("alice");
        await requestReleaseLookup("alice");
        expect(mockSet).toHaveBeenCalledWith(
            "release-lookup:requested:alice",
            "1",
            { NX: true, EX: 120 },
        );
        expect(mockAdd.mock.calls).toEqual([
            [
                "release-lookup",
                { userId: "alice" },
                { jobId: "release-lookup:visit:alice", priority: 1 },
            ],
        ]);
    });

    it("does not hold up the page when Redis fails or hangs", async () => {
        mockSet.mockRejectedValueOnce(new Error("down"));
        await requestReleaseLookup("alice");
        jest.useFakeTimers();
        try {
            mockSet.mockReturnValue(new Promise(() => undefined));
            const request = requestReleaseLookup("alice");
            await jest.advanceTimersByTimeAsync(500);
            await request;
        } finally {
            jest.useRealTimers();
        }
        expect(mockWarn).toHaveBeenCalledTimes(2);
        expect(mockAdd).not.toHaveBeenCalled();
    });
});

describe("queueReleaseLookups", () => {
    beforeEach(() => jest.resetAllMocks());

    it("fails instead of holding up other jobs when Redis hangs", async () => {
        mockGroupBy.mockResolvedValue([{ userId: "alice" }]);
        mockAddBulk.mockReturnValue(new Promise(() => undefined));
        jest.useFakeTimers();
        try {
            const queued = expect(queueReleaseLookups()).rejects.toThrow();
            await jest.advanceTimersByTimeAsync(30_000);
            await queued;
        } finally {
            jest.useRealTimers();
        }
    });

    it("prunes first and then queues the active listeners behind visits", async () => {
        const now = new Date("2026-05-10T12:00:00Z");
        mockGroupBy.mockResolvedValue([{ userId: "alice" }, { userId: "bob" }]);
        expect(await queueReleaseLookups(now)).toBe(2);
        expect(mockPrune).toHaveBeenCalledWith(now);
        expect(mockAddBulk.mock.calls[0][0]).toEqual(
            ["alice", "bob"].map((userId) => ({
                name: "release-lookup",
                data: { userId },
                opts: {
                    jobId: `release-lookup:scheduled:${userId}`,
                    priority: 10,
                },
            })),
        );
    });
});
