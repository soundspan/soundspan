const mockGet = jest.fn();
const mockSet = jest.fn();
const mockSelect = jest.fn();
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: mockGet, set: mockSet },
}));
jest.mock("../../../utils/logger", () => ({
    logger: { child: () => ({ debug: jest.fn() }) },
}));
jest.mock("../tasteHints", () => ({ selectTasteTrackIds: mockSelect }));

import { loadGenreTrackIds } from "../genreTracks";

const NOW = new Date("2026-05-10T12:00:00Z");
const load = (genres = ["dub", "rock"], now = NOW) =>
    loadGenreTrackIds("alice", genres, now);
const keyOf = (call: number) => mockGet.mock.calls[call][0];

describe("loadGenreTrackIds", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockGet.mockResolvedValue(null);
        mockSet.mockResolvedValue("OK");
        mockSelect.mockResolvedValue(["new"]);
    });

    it("selects once and then reads the kept songs", async () => {
        expect(await load()).toEqual(["new"]);
        expect(mockSet).toHaveBeenCalledWith(keyOf(0), '["new"]', {
            NX: true,
            EX: 24 * 60 * 60,
        });
        mockGet.mockResolvedValue('["kept"]');
        expect(await load()).toEqual(["kept"]);
        expect(mockSelect).toHaveBeenCalledTimes(1);
    });

    it("keeps one selection per listener, day and set of genres", async () => {
        await load(["dub", "rock"]);
        await load(["rock", "dub"]);
        await load(["dub"]);
        await load(["dub", "rock"], new Date("2026-05-11T00:00:00Z"));
        expect(keyOf(1)).toBe(keyOf(0));
        expect(new Set([0, 2, 3].map(keyOf)).size).toBe(3);
    });

    it("takes the songs of a request that was faster", async () => {
        mockSet.mockResolvedValue(null);
        mockGet.mockResolvedValueOnce(null).mockResolvedValueOnce('["won"]');
        expect(await load()).toEqual(["won"]);
    });

    it.each(["not json", '{"a":1}', "[1]"])(
        "selects again when the kept value is %s",
        async (value) => {
            mockGet.mockResolvedValue(value);
            expect(await load()).toEqual(["new"]);
        },
    );

    it("goes on when Redis fails or hangs", async () => {
        mockGet.mockRejectedValueOnce(new Error("down"));
        mockSet.mockRejectedValueOnce(new Error("down"));
        expect(await load()).toEqual(["new"]);
        jest.useFakeTimers();
        try {
            const never = new Promise(() => undefined);
            mockGet.mockReturnValue(never);
            mockSet.mockReturnValue(never);
            const tracks = load();
            await jest.advanceTimersByTimeAsync(500);
            expect(await tracks).toEqual(["new"]);
        } finally {
            jest.useRealTimers();
        }
    });
});
