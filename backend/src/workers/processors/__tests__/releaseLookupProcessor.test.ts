const mockDue = jest.fn();
const mockRefresh = jest.fn();
const mockWeights = jest.fn();
const mockCovers = jest.fn();
const mockResolve = jest.fn();
jest.mock("../../../utils/logger", () => {
    const logger = { warn: jest.fn(), debug: jest.fn() };
    return { logger: { child: () => logger } };
});
jest.mock("../../../services/listenerDiscovery/recentReleases", () => ({
    ARTISTS_PER_LOOKUP: 2,
    findDueArtists: mockDue,
    refreshReleases: mockRefresh,
}));
jest.mock("../../../services/listenerDiscovery/releaseArtists", () => ({
    loadArtistWeights: mockWeights,
}));
jest.mock("../../../services/listenerDiscovery/newReleases", () => ({
    listShelfCovers: mockCovers,
}));
jest.mock("../../../services/listenerTaste/tasteProfile", () => ({
    loadTasteProfile: async () => ({ seeds: ["own"], knownKeys: new Set() }),
    loadLibrarySeeds: async () => ["library"],
}));
jest.mock("../../../services/metadata/albumCoverResolver", () => ({
    resolveAlbumCover: mockResolve,
}));

import { processReleaseLookup } from "../releaseLookupProcessor";

const NOW = new Date("2026-05-10T12:00:00Z");
const run = () => processReleaseLookup({ data: { userId: "alice" } }, NOW);
const COVER = { artistName: "Air", albumTitle: "One" };

describe("processReleaseLookup", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockWeights.mockImplementation(
            async ([seed]: string[]) => new Map([[`${seed}-artist`, 1]]),
        );
        mockDue.mockResolvedValue(["a", "b", "c"]);
        mockCovers.mockResolvedValue([COVER, COVER]);
    });

    it("looks up own and library artists in batches, then the covers", async () => {
        mockResolve.mockRejectedValueOnce(new Error("no cover"));
        expect(await run()).toBe(3);
        expect(mockDue).toHaveBeenCalledWith(
            ["own-artist", "library-artist"],
            NOW,
        );
        expect(mockRefresh.mock.calls).toEqual([
            [["a", "b"], NOW, expect.any(Number)],
            [["c"], NOW, expect.any(Number)],
        ]);
        expect(mockResolve).toHaveBeenCalledTimes(2);
    });

    it("stops at the first failed batch and still prepares covers", async () => {
        mockRefresh.mockRejectedValue(new Error("busy"));
        expect(await run()).toBe(0);
        expect(mockRefresh).toHaveBeenCalledTimes(1);
        expect(mockResolve).toHaveBeenCalledTimes(2);
    });

    it("ends when its time is over", async () => {
        jest.useFakeTimers();
        try {
            mockRefresh.mockReturnValue(new Promise(() => undefined));
            const lookup = run();
            await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
            expect(await lookup).toBe(0);
            expect(mockResolve).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });
});
