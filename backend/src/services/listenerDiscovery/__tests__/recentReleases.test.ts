const mockSearch = jest.fn();
const mockChecks = jest.fn();
const table = () => ({ deleteMany: jest.fn(), createMany: jest.fn() });
const mockTx = {
    recentRelease: table(),
    releaseArtistCheck: { ...table(), findMany: jest.fn() },
};
jest.mock("../../../utils/db", () => ({
    prisma: {
        releaseArtistCheck: { findMany: mockChecks },
        $transaction: (work: (tx: unknown) => unknown) => work(mockTx),
    },
}));
jest.mock("../../../utils/advisoryLocks", () => ({
    acquireRecentReleasesLock: jest.fn(),
}));
jest.mock("../../musicbrainz", () => ({
    musicBrainzService: { searchArtistReleaseGroups: mockSearch },
}));

import { findDueArtists, refreshReleases } from "../recentReleases";

const NOW = new Date("2026-05-10T12:00:00Z");
const hoursAgo = (hours: number) =>
    new Date(NOW.getTime() - hours * 60 * 60 * 1000);

/** Answer with `perArtist` matches for each artist and one entry per page. */
const answer = (
    perArtist: number,
    releaseGroups: object[] = [{ id: "?", title: "" }],
) =>
    mockSearch.mockImplementation(async ({ artistMbids }) => ({
        releaseGroups,
        received: 1,
        total: artistMbids.length * perArtist,
        pageSize: 1,
    }));
const storedArtists = () =>
    mockTx.releaseArtistCheck.createMany.mock.calls.map(([{ data }]) =>
        data.map(({ artistMbid }: { artistMbid: string }) => artistMbid),
    );

describe("refreshReleases", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockTx.releaseArtistCheck.findMany.mockResolvedValue([]);
    });

    it("halves the group until every answer fits", async () => {
        answer(2);
        await refreshReleases(["a", "b", "c", "d", "e"], NOW);
        expect(storedArtists()).toEqual([["a", "b"], ["c"], ["d", "e"]]);
    });

    it("ends with a single artist whose answer never fits", async () => {
        answer(100);
        await refreshReleases(["a"], NOW);
        expect(mockSearch).toHaveBeenCalledTimes(5);
        expect(storedArtists()).toEqual([["a"]]);
        // Rows outside the partial answer stay.
        expect(mockTx.recentRelease.deleteMany).toHaveBeenCalledWith({
            where: {
                OR: [{ rgMbid: { in: [] } }],
                NOT: { artistMbids: { hasSome: [] } },
            },
        });
    });

    it("deletes nothing for an answer that it cannot read fully", async () => {
        const deleted = () =>
            mockTx.recentRelease.deleteMany.mock.calls[0][0].where.OR.length;
        answer(1, []);
        await refreshReleases(["a"], NOW);
        expect(deleted()).toBe(1);
        jest.clearAllMocks();
        answer(1, [{ id: "?", title: "" }]);
        await refreshReleases(["a"], NOW);
        expect(deleted()).toBe(2);
    });

    it("stores nothing when a query fails or nobody is asked for", async () => {
        mockSearch.mockRejectedValue(new Error("busy"));
        await expect(refreshReleases(["a"], NOW)).rejects.toThrow("busy");
        await refreshReleases([], NOW);
        expect(storedArtists()).toEqual([]);
    });
});

describe("findDueArtists", () => {
    it("puts new artists first and skips fresh ones", async () => {
        mockChecks.mockResolvedValue([
            { artistMbid: "fresh", checkedAt: hoursAgo(19) },
            { artistMbid: "old", checkedAt: hoursAgo(21) },
            { artistMbid: "older", checkedAt: hoursAgo(50) },
        ]);
        expect(
            await findDueArtists(["fresh", "old", "older", "new", "new"], NOW),
        ).toEqual(["new", "older", "old"]);
    });
});
