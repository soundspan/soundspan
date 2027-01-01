const mockFindMany = jest.fn();
const mockRefresh = jest.fn();
const mockClaim = jest.fn();
const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

jest.mock("../../../utils/db", () => ({
    prisma: { podcast: { findMany: mockFindMany } },
}));
jest.mock("../../../utils/logger", () => ({
    logger: { ...mockLogger, child: () => mockLogger },
}));
jest.mock("../../../services/podcastFeedRefresh", () => ({
    refreshPodcastFeed: mockRefresh,
}));
jest.mock("../../../utils/schedulerClaim", () => ({
    runWithSchedulerClaim: mockClaim,
}));

const MINUTE_MS = 60_000;
const due = (...ids: string[]) =>
    mockFindMany.mockResolvedValue(ids.map((id) => ({ id, title: id })));
const tried = () => mockRefresh.mock.calls.map(([id]) => id);
/** A request that ends only when its signal aborts it. */
const hang = (_id: string, signal: AbortSignal) =>
    new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
    });

describe("processPodcastFeedRefresh", () => {
    let run: typeof import("../podcastFeedRefreshProcessor").processPodcastFeedRefresh;
    let setDraining: typeof import("../../../utils/runtimeLifecycle").setRuntimeDrainState;
    beforeEach(async () => {
        jest.resetAllMocks();
        jest.useFakeTimers();
        mockRefresh.mockResolvedValue({ newEpisodesCount: 1 });
        mockClaim.mockImplementation(async (_key, _ttl, _name, work) => ({
            acquired: true,
            value: await work(),
        }));
        // The module remembers where the last run stopped.
        await jest.isolateModulesAsync(async () => {
            ({ setRuntimeDrainState: setDraining } =
                await import("../../../utils/runtimeLifecycle"));
            ({ processPodcastFeedRefresh: run } =
                await import("../podcastFeedRefreshProcessor"));
        });
    });
    afterEach(() => jest.useRealTimers());

    it("leaves the feeds to the worker that already refreshes them", async () => {
        mockClaim.mockResolvedValue({ acquired: false });
        await expect(run()).resolves.toBe(false);
        expect(mockFindMany).not.toHaveBeenCalled();
        expect(mockRefresh).not.toHaveBeenCalled();
    });

    it("continues after a broken feed", async () => {
        due("a", "b", "c");
        mockRefresh.mockRejectedValueOnce(new Error("no feed"));
        await expect(run()).resolves.toBe(true);
        expect(tried()).toEqual(["a", "b", "c"]);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
    });

    it("cancels a feed that hangs for 30 seconds before it starts the next", async () => {
        due("a", "b");
        mockRefresh.mockImplementationOnce(hang);
        const finished = run();
        await jest.advanceTimersByTimeAsync(29_999);
        expect(tried()).toEqual(["a"]);
        await jest.advanceTimersByTimeAsync(1);
        await finished;
        expect(mockRefresh.mock.calls[0][1].aborted).toBe(true);
        expect(tried()).toEqual(["a", "b"]);
    });

    it("gives every feed a turn when hanging feeds use up the time", async () => {
        const hanging = Array.from({ length: 12 }, (_, i) => `hang-${i}`);
        due(...hanging, "healthy");
        mockRefresh.mockImplementation(async (id, signal) =>
            id === "healthy" ? { newEpisodesCount: 0 } : hang(id, signal),
        );
        const first = run();
        await jest.advanceTimersByTimeAsync(5 * MINUTE_MS);
        await first;
        expect(tried()).toHaveLength(10);
        expect(tried()).not.toContain("healthy");

        const second = run();
        await jest.advanceTimersByTimeAsync(5 * MINUTE_MS);
        await second;
        expect(tried()).toContain("healthy");
        expect(new Set(tried()).size).toBe(13);
    });

    it("stops at shutdown without reporting a broken feed", async () => {
        due("a", "b");
        mockRefresh.mockImplementationOnce(async () => {
            setDraining(true);
            throw new Error("aborted");
        });
        await run();
        expect(tried()).toEqual(["a"]);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("fails when the due feeds cannot be read", async () => {
        mockFindMany.mockRejectedValue(new Error("no table"));
        await expect(run()).rejects.toThrow("no table");
    });
});
