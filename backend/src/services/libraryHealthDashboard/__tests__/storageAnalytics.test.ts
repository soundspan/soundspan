const groupBy = jest.fn();
const findMany = jest.fn();
jest.mock("../../../utils/db", () => ({
    prisma: { track: { groupBy, findMany } },
}));

import { loadStorageAnalytics } from "../storageAnalytics";

describe("library health storage analytics", () => {
    beforeEach(() => jest.clearAllMocks());

    it("groups formats and ranks artists", async () => {
        groupBy.mockResolvedValueOnce([
            {
                mime: "audio/mpeg",
                _count: { _all: 2 },
                _sum: { fileSize: 16_000_000n },
            },
        ]);
        findMany.mockResolvedValueOnce([
            {
                mime: "audio/mpeg",
                fileSize: 8_000_000n,
                duration: 320,
                album: { artist: { id: "a1", name: "Artist" } },
            },
            {
                mime: "audio/mpeg",
                fileSize: 8_000_000n,
                duration: 0,
                album: { artist: { id: "a1", name: "Artist" } },
            },
        ]);

        const result = await loadStorageAnalytics();

        expect(result.formats[0]).toEqual(
            expect.objectContaining({
                trackCount: 2,
                totalFileSize: 16_000_000,
                averageBitrateKbps: 200,
                bitrateSampleSize: 1,
            }),
        );
        expect(result.topArtists[0]).toEqual({
            artistId: "a1",
            artistName: "Artist",
            trackCount: 2,
            totalFileSize: 16_000_000,
        });
        expect(() => JSON.stringify(result)).not.toThrow();
    });

    it("returns only the 25 largest artists and orders ties by name", async () => {
        const rows = Array.from({ length: 26 }, (_, index) => ({
            mime: "audio/flac",
            fileSize: 4_294_967_297n + BigInt(Math.floor(index / 2)),
            duration: 300,
            album: {
                artist: {
                    id: String(index),
                    name: String.fromCharCode(90 - index),
                },
            },
        }));
        groupBy.mockResolvedValueOnce([]);
        findMany.mockResolvedValueOnce(rows);
        const { topArtists } = await loadStorageAnalytics();
        expect(topArtists).toHaveLength(25);
        expect(topArtists.map((artist) => artist.artistName).join("")).toBe(
            "ABCDEFGHIJKLMNOPQRSTUVWXY",
        );
        expect(topArtists[0].totalFileSize).toBe(4_294_967_309);
    });

    it("rejects an unrepresentable MIME total instead of rounding it", async () => {
        groupBy.mockResolvedValueOnce([
            {
                mime: null,
                _count: { _all: 2 },
                _sum: { fileSize: 9_007_199_254_740_993n },
            },
        ]);
        findMany.mockResolvedValueOnce([]);
        await expect(loadStorageAnalytics()).rejects.toThrow(RangeError);
    });
});
