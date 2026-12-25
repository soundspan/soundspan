const mockIsConfigured = jest.fn();
const mockRefresh = jest.fn();
const mockRefreshKey = jest.fn();
const mockSettings = jest.fn();
const mockFill = jest.fn();
const mockClaim = jest.fn();
const mockConfig = { features: { discovery: true } };

jest.mock("../../../config", () => ({ config: mockConfig }));
jest.mock("../../../services/lastfm", () => ({
    lastFmService: {
        isConfigured: mockIsConfigured,
        refreshApiKey: mockRefreshKey,
    },
}));
jest.mock("../../../services/listenerDiscovery/chartSongs", () => ({
    refreshChart: mockRefresh,
    fillSongFacts: mockFill,
}));
jest.mock("../../../utils/systemSettings", () => ({
    getSystemSettings: mockSettings,
}));
jest.mock("../../../utils/schedulerClaim", () => ({
    runWithSchedulerClaim: mockClaim,
}));

import { processTrendingChart } from "../trendingChartProcessor";

describe("processTrendingChart", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockConfig.features.discovery = true;
        mockIsConfigured.mockResolvedValue(true);
        mockFill.mockResolvedValue(0);
        mockClaim.mockImplementation(async (_key, _ttl, _name, work) => {
            await work();
            return { acquired: true };
        });
    });

    it("refreshes the chart and then looks up missing facts", async () => {
        await expect(processTrendingChart()).resolves.toBe(true);
        expect(mockRefresh).toHaveBeenCalledTimes(1);
        const [now, deadlineMs] = mockFill.mock.calls[0];
        expect(deadlineMs - now.getTime()).toBe(5 * 60_000);
    });

    it("still fills facts when the chart cannot be read, and then fails", async () => {
        mockRefresh.mockRejectedValue(new Error("down"));
        await expect(processTrendingChart()).rejects.toThrow("down");
        expect(mockFill).toHaveBeenCalledTimes(1);
    });

    it("reads the key again, because an admin can add it at any time", async () => {
        mockIsConfigured.mockImplementation(
            async () => mockRefreshKey.mock.calls.length > 0,
        );
        await expect(processTrendingChart()).resolves.toBe(true);
        // Settings are cached for a minute, so the read has to skip the cache.
        expect(mockSettings).toHaveBeenCalledWith(true);
    });

    it("does nothing without a Last.fm key or with discovery off", async () => {
        mockIsConfigured.mockResolvedValueOnce(false);
        await expect(processTrendingChart()).resolves.toBe(false);
        mockConfig.features.discovery = false;
        await expect(processTrendingChart()).resolves.toBe(false);
        expect(mockClaim).not.toHaveBeenCalled();
    });

    it("leaves the work to the worker that holds the claim", async () => {
        mockClaim.mockResolvedValue({ acquired: false });
        await expect(processTrendingChart()).resolves.toBe(false);
        expect(mockRefresh).not.toHaveBeenCalled();
    });
});
