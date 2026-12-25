const mockGroupBy = jest.fn();
const mockFindArtists = jest.fn();
const mockLoadProfile = jest.fn();
const mockPrepare = jest.fn();
const mockPrune = jest.fn();
const mockRefresh = jest.fn();
const mockResolveImage = jest.fn();
const features = { discovery: true };

jest.mock("../../../config", () => ({ config: { features } }));
jest.mock("../../../utils/db", () => ({
    prisma: {
        play: { groupBy: mockGroupBy },
        artist: { findMany: mockFindArtists },
    },
}));
jest.mock("../../../utils/logger", () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return { logger: { child: () => logger } };
});
jest.mock("../../../services/listenerTaste/tasteProfile", () => ({
    loadTasteProfile: mockLoadProfile,
}));
jest.mock("../../../services/listenerDiscovery/seedNeighbors", () => ({
    MAX_SEEDS: 2,
}));
jest.mock("../../../services/listenerDiscovery/artistSuggestions", () => ({
    prepareArtistSuggestions: mockPrepare,
    pruneArtistSuggestions: mockPrune,
}));
jest.mock("../../artistEnrichment", () => ({
    refreshSimilarArtists: mockRefresh,
}));
jest.mock("../../../services/metadata/artistImageResolver", () => ({
    resolveArtistImage: mockResolveImage,
}));

import { processListenerSuggestions } from "../listenerSuggestionsProcessor";

const profile = (...ids: (string | null)[]) => ({
    seeds: ids.map((artistId) => ({ artistId })),
    knownKeys: new Set(),
});

describe("processListenerSuggestions", () => {
    beforeEach(() => {
        features.discovery = true;
        mockGroupBy.mockResolvedValue([{ userId: "alice" }, { userId: "bob" }]);
        mockFindArtists.mockImplementation(async ({ where }) =>
            where.id.in.map((id: string) => ({ id })),
        );
        mockLoadProfile.mockResolvedValue(profile("air", "moby", "third"));
        mockPrepare.mockResolvedValue([{ artistName: "New", mbid: null }]);
        mockRefresh.mockResolvedValue(true);
        mockResolveImage.mockResolvedValue(null);
    });
    afterEach(() => jest.restoreAllMocks());

    it("refreshes shared seeds once and looks up pictures", async () => {
        expect(await processListenerSuggestions()).toEqual({
            skipped: false,
            listeners: 2,
            prepared: 2,
            changed: 2,
        });
        expect(mockRefresh.mock.calls.map(([artist]) => artist.id)).toEqual([
            "air",
            "moby",
        ]);
        expect(mockResolveImage).toHaveBeenCalledWith({
            artistName: "New",
            mbid: null,
        });
    });

    it("does nothing while discovery is off", async () => {
        features.discovery = false;
        const result = await processListenerSuggestions();
        expect(result.skipped).toBe(true);
        expect(mockGroupBy).not.toHaveBeenCalled();
    });

    it("goes on after a failed listener and a failed lookup", async () => {
        mockLoadProfile.mockRejectedValueOnce(new Error("db"));
        mockRefresh.mockRejectedValue(new Error("down"));
        const result = await processListenerSuggestions();
        expect(result).toMatchObject({ listeners: 2, prepared: 1, changed: 0 });
        expect(mockPrepare).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["lookup", mockRefresh],
        ["query", mockLoadProfile],
    ])("leaves a %s behind that outlasts the time", async (_kind, work) => {
        jest.useFakeTimers();
        try {
            work.mockReturnValue(new Promise(() => undefined));
            const run = processListenerSuggestions();
            await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
            expect(await run).toMatchObject({ listeners: 2, prepared: 0 });
            expect(mockPrepare).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it("stops when its time is over", async () => {
        const start = Date.now();
        const clock = jest.spyOn(Date, "now").mockReturnValue(start);
        mockPrepare.mockImplementation(async () => {
            clock.mockReturnValue(start + 11 * 60 * 1000);
            return [{ artistName: "New", mbid: null }];
        });
        const result = await processListenerSuggestions();
        expect(result).toMatchObject({ listeners: 2, prepared: 1 });
        expect(mockResolveImage).not.toHaveBeenCalled();
    });
});
