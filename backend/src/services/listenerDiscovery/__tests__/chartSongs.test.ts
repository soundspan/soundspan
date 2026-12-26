const mockChart = jest.fn();
const mockDeezer = jest.fn();
const mockFindMany = jest.fn();
const mockUpdateMany = jest.fn();
const mockTx = {
    chartSong: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
    },
};
jest.mock("../../../utils/db", () => ({
    prisma: {
        chartSong: { findMany: mockFindMany, updateMany: mockUpdateMany },
        $transaction: (work: (tx: unknown) => unknown) => work(mockTx),
    },
}));
jest.mock("../../lastfm", () => ({
    lastFmService: { getChartTracks: mockChart },
}));
jest.mock("../../catalogSearch/deezerCatalog", () => ({
    findDeezerSong: mockDeezer,
}));

import { fillSongFacts, refreshChart } from "../chartSongs";

const NOW = new Date("2026-05-10T12:00:00Z");
const LATER = Date.now() + 60_000;
const AIR = "f59c5520-5f46-4d2c-b2c4-822eabf53419";
const OTHER = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
const row = (artist: string, name: string) => ({
    name,
    artist: { name: artist },
});
const stored = (artistName: string, title: string, extra: object = {}) => ({
    songKey: `${artistName}|${title}`.toLowerCase(),
    title,
    artistName,
    artistMbid: null,
    durationSec: null,
    ...extra,
});
const deezer = (artist: string, title: string) => ({
    artist,
    title,
    album: "Moon Safari",
    durationSec: 298,
    isrc: "FRZ119800010",
    image: "https://covers/1.jpg",
});

beforeEach(() => jest.resetAllMocks());

describe("refreshChart", () => {
    it("replaces the chart and keeps known facts", async () => {
        mockChart.mockResolvedValue([row("Air", "Sexy"), row("Moby", "Go")]);
        const facts = {
            album: "Moon Safari",
            durationSec: 298,
            isrc: "FRZ119800010",
            coverUrl: "https://covers/1.jpg",
            factsCheckedAt: NOW,
        };
        mockTx.chartSong.findMany.mockResolvedValue([
            stored("Air", "Sexy", facts),
        ]);
        await expect(refreshChart(NOW, LATER)).resolves.toBe(2);
        const [{ data }] = mockTx.chartSong.createMany.mock.calls[0];
        expect(data).toEqual([
            expect.objectContaining({ rank: 1, listedAt: NOW, ...facts }),
            expect.objectContaining({
                rank: 2,
                coverUrl: null,
                factsCheckedAt: null,
            }),
        ]);
    });

    it.each([
        ["another artist", { mbid: OTHER }, 0],
        ["another length", { mbid: AIR }, 420],
    ])(
        "looks a song up again when the chart names %s",
        async (_n, mbid, duration) => {
            mockChart.mockResolvedValue([
                { name: "Sexy", artist: { name: "Air", ...mbid }, duration },
            ]);
            mockTx.chartSong.findMany.mockResolvedValue([
                stored("Air", "Sexy", {
                    artistMbid: AIR,
                    durationSec: 298,
                    isrc: "FRZ119800010",
                    factsCheckedAt: NOW,
                }),
            ]);
            await refreshChart(NOW, LATER);
            const [{ data }] = mockTx.chartSong.createMany.mock.calls[0];
            expect(data[0]).toMatchObject({ isrc: null, factsCheckedAt: null });
        },
    );

    it("remembers the artist id while the chart leaves it out", async () => {
        mockChart.mockResolvedValue([row("Air", "Sexy")]);
        mockTx.chartSong.findMany.mockResolvedValue([
            stored("Air", "Sexy", { artistMbid: AIR }),
        ]);
        await refreshChart(NOW, LATER);
        const [{ data }] = mockTx.chartSong.createMany.mock.calls[0];
        expect(data[0].artistMbid).toBe(AIR);
    });

    it.each([
        ["fails", () => mockChart.mockRejectedValue(new Error("down"))],
        ["has no song", () => mockChart.mockResolvedValue([])],
    ])("keeps the stored chart when the request %s", async (_name, answer) => {
        answer();
        await expect(refreshChart(NOW, LATER)).rejects.toThrow();
        expect(mockTx.chartSong.deleteMany).not.toHaveBeenCalled();
    });
});

describe("fillSongFacts", () => {
    it("stores the facts of the same version by the same artist", async () => {
        mockFindMany.mockResolvedValue([stored("Air", "Sexy Boy")]);
        mockDeezer.mockResolvedValue([
            deezer("Tribute Band", "Sexy Boy"),
            deezer("Air", "Sexy Boy (Live)"),
            { ...deezer("AIR", "Sexy Boy (Remastered)"), album: "Best Of" },
        ]);
        await expect(fillSongFacts(NOW, LATER)).resolves.toBe(1);
        expect(mockUpdateMany).toHaveBeenCalledWith({
            where: { songKey: "air|sexy boy" },
            data: {
                factsCheckedAt: NOW,
                album: "Best Of",
                durationSec: 298,
                isrc: "FRZ119800010",
                coverUrl: "https://covers/1.jpg",
            },
        });
    });

    it("keeps the length that the chart names", async () => {
        mockFindMany.mockResolvedValue([
            stored("Air", "Sexy Boy", { durationSec: 280 }),
        ]);
        mockDeezer.mockResolvedValue([deezer("Air", "Sexy Boy")]);
        await fillSongFacts(NOW, LATER);
        expect(mockUpdateMany.mock.calls[0][0].data.durationSec).toBe(280);
    });

    it("prefers the closest length and refuses another cut", async () => {
        mockFindMany.mockResolvedValue([
            stored("Air", "Sexy Boy", { durationSec: 298 }),
        ]);
        const row = (durationSec: number | null, album: string) => ({
            ...deezer("Air", "Sexy Boy"),
            durationSec,
            album,
        });
        mockDeezer.mockResolvedValueOnce([
            row(420, "Mixes"),
            row(null, "Unknown"),
            row(310, "Edit"),
            row(299, "Album"),
        ]);
        await fillSongFacts(NOW, LATER);
        expect(mockUpdateMany.mock.calls[0][0].data.album).toBe("Album");

        mockDeezer.mockResolvedValueOnce([row(420, "Mixes")]);
        await fillSongFacts(NOW, LATER);
        expect(mockUpdateMany.mock.calls[1][0].data).toEqual({
            factsCheckedAt: NOW,
        });
    });

    it("stops waiting for a provider at the deadline", async () => {
        mockFindMany.mockResolvedValue([stored("Air", "Sexy Boy")]);
        mockDeezer.mockReturnValue(new Promise(() => {}));
        await expect(fillSongFacts(NOW, Date.now() + 30)).resolves.toBe(0);
        expect(mockUpdateMany).not.toHaveBeenCalled();

        mockChart.mockReturnValue(new Promise(() => {}));
        await expect(refreshChart(NOW, Date.now() + 30)).rejects.toThrow();
        expect(mockTx.chartSong.deleteMany).not.toHaveBeenCalled();
    });

    it("searches without labels and remembers a miss", async () => {
        mockFindMany.mockResolvedValue([stored("Air", "Sexy Boy (feat. B)")]);
        mockDeezer.mockResolvedValue([]);
        await fillSongFacts(NOW, LATER);
        expect(mockDeezer).toHaveBeenCalledWith("Air", "Sexy Boy");
        expect(mockUpdateMany.mock.calls[0][0].data).toEqual({
            factsCheckedAt: NOW,
        });
    });

    it("goes on after one failure and gives up after five", async () => {
        const songs = Array.from({ length: 8 }, (_, i) =>
            stored("Air", `S${i}`),
        );
        mockFindMany.mockResolvedValue(songs);
        mockDeezer.mockRejectedValueOnce(new Error("quota"));
        mockDeezer.mockResolvedValue([]);
        await expect(fillSongFacts(NOW, LATER)).resolves.toBe(7);

        mockDeezer.mockReset().mockRejectedValue(new Error("down"));
        await expect(fillSongFacts(NOW, LATER)).resolves.toBe(0);
        expect(mockDeezer).toHaveBeenCalledTimes(5);
    });

    it("starts no lookup after the deadline", async () => {
        mockFindMany.mockResolvedValue([stored("Air", "Sexy Boy")]);
        await expect(fillSongFacts(NOW, Date.now() - 1)).resolves.toBe(0);
        expect(mockDeezer).not.toHaveBeenCalled();
    });
});
