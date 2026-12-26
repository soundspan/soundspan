const mockSongs = jest.fn();
const mockArtists = jest.fn();
const mockList = jest.fn();
jest.mock("../../lastfm", () => ({
    lastFmService: {
        getChartTracks: mockSongs,
        getTopChartArtists: mockArtists,
    },
}));
jest.mock("../../deezer", () => ({ deezerService: { readList: mockList } }));
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: async () => null, setEx: async () => "OK" },
}));

import { parseChart } from "../../listenerDiscovery/trendingPolicy";
import { LastFmAccessError } from "../../lastfmAccess";
import { loadPopularArtists, loadSongChart } from "../charts";

beforeEach(() => jest.resetAllMocks());

describe("loadSongChart", () => {
    it("reads the Last.fm chart with a key that may read it", async () => {
        const rows = [{ name: "Go", artist: { name: "Moby" } }];
        mockSongs.mockResolvedValue(rows);
        await expect(loadSongChart(200)).resolves.toEqual(rows);
        expect(mockList).not.toHaveBeenCalled();
    });

    it("reads the Deezer chart otherwise, in a form the chart rules know", async () => {
        mockSongs.mockRejectedValue(new LastFmAccessError("refused"));
        mockList.mockResolvedValue([
            { title: "Go", duration: 238, artist: { name: "Moby" } },
            { title: "Broken" },
            { title: "Sexy Boy", duration: 0, artist: { name: "Air" } },
        ]);
        const chart = parseChart(await loadSongChart(200));
        expect(mockList).toHaveBeenCalledWith(["chart", "0", "tracks"], {
            limit: 200,
        });
        expect(chart).toMatchObject([
            { rank: 1, title: "Go", artistName: "Moby", durationSec: 238 },
            {
                rank: 2,
                title: "Sexy Boy",
                artistName: "Air",
                durationSec: null,
            },
        ]);
    });

    it("fails when no chart answers", async () => {
        mockSongs.mockRejectedValue(new LastFmAccessError("refused"));
        mockList.mockRejectedValue(new Error("down"));
        await expect(loadSongChart(200)).rejects.toThrow("down");
    });
});

describe("loadPopularArtists", () => {
    it("reads the Deezer chart when Last.fm sends nobody", async () => {
        mockArtists.mockResolvedValue([]);
        mockList.mockResolvedValue([
            { id: 9, name: "Moby", picture_xl: "https://covers/9.jpg" },
        ]);
        await expect(loadPopularArtists(20)).resolves.toEqual([
            {
                type: "music",
                id: "Moby",
                name: "Moby",
                listeners: 0,
                playCount: 0,
                url: "https://www.deezer.com/artist/9",
                image: "https://covers/9.jpg",
            },
        ]);
    });
});
