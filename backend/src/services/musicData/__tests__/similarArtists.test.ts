const mockLastFm = jest.fn();
const mockSearch = jest.fn();
const mockList = jest.fn();
const mockStore = new Map<string, string>();
jest.mock("../../lastfm", () => ({
    lastFmService: { lookUpSimilarArtists: mockLastFm },
}));
jest.mock("../../deezer", () => ({
    deezerService: { searchCatalog: mockSearch, readList: mockList },
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: {
        get: async (key: string) => mockStore.get(key) ?? null,
        setEx: async (key: string, _ttl: number, value: string) =>
            mockStore.set(key, value),
    },
}));

import { LastFmAccessError } from "../../lastfmAccess";
import { getSimilarArtists, lookUpSimilarArtists } from "../similarArtists";

const artist = (id: number, name: string, nb_fan = 1) => ({ id, name, nb_fan });

beforeEach(() => {
    jest.resetAllMocks();
    mockStore.clear();
    mockLastFm.mockRejectedValue(new LastFmAccessError("refused"));
    mockSearch.mockResolvedValue([artist(1, "Air")]);
    mockList.mockResolvedValue([artist(2, "Zero 7"), artist(3, "Moby")]);
});

describe("lookUpSimilarArtists", () => {
    it("prefers Last.fm and does not ask Deezer then", async () => {
        const found = [{ name: "Zero 7", mbid: "id", match: 0.9, url: "u" }];
        mockLastFm.mockResolvedValue(found);
        await expect(lookUpSimilarArtists("mbid", "Air", 5)).resolves.toEqual(
            found,
        );
        expect(mockLastFm).toHaveBeenCalledWith("mbid", "Air", 5);
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it.each([
        ["refuses the key", new LastFmAccessError("refused")],
        ["is down", new Error("down")],
    ])("asks Deezer when Last.fm %s", async (_, error) => {
        mockLastFm.mockRejectedValue(error);
        const similar = await lookUpSimilarArtists("", "Air");
        expect(similar.map(({ name, match }) => [name, match])).toEqual([
            ["Zero 7", 1],
            ["Moby", 0.3],
        ]);
        expect(mockList).toHaveBeenCalledWith(["artist", "1", "related"], {
            limit: 50,
        });
    });

    it("asks Deezer when Last.fm does not know the artist", async () => {
        mockLastFm.mockResolvedValue([]);
        await expect(lookUpSimilarArtists("", "Air")).resolves.toHaveLength(2);
    });

    it("takes the artist with that name and the most fans", async () => {
        mockSearch.mockResolvedValue([
            artist(7, "Air Supply", 900),
            artist(8, "AIR", 5),
            artist(9, "Air", 70),
        ]);
        await lookUpSimilarArtists("", "Air");
        expect(mockList.mock.calls[0][0]).toEqual(["artist", "9", "related"]);
    });

    it("finds nobody when Deezer lists no artist with that name", async () => {
        mockSearch.mockResolvedValue([artist(7, "Air Supply")]);
        await expect(lookUpSimilarArtists("", "Air")).resolves.toEqual([]);
        expect(mockList).not.toHaveBeenCalled();
    });

    it("limits the list and asks Deezer once per artist", async () => {
        await expect(lookUpSimilarArtists("", "Air", 1)).resolves.toHaveLength(
            1,
        );
        await expect(lookUpSimilarArtists("", "air", 9)).resolves.toHaveLength(
            2,
        );
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect(mockList).toHaveBeenCalledTimes(1);
    });

    it("reports a failure, which is not an empty list, and caches none", async () => {
        mockList.mockRejectedValueOnce(new Error("quota"));
        await expect(lookUpSimilarArtists("", "Air")).rejects.toThrow("quota");
        await expect(lookUpSimilarArtists("", "Air")).resolves.toHaveLength(2);
        mockStore.clear();
        mockList.mockRejectedValueOnce(new Error("quota"));
        await expect(getSimilarArtists("", "Air")).resolves.toEqual([]);
    });

    it("asks again when the search found nobody", async () => {
        mockSearch.mockResolvedValueOnce([]);
        await expect(lookUpSimilarArtists("", "Air")).resolves.toEqual([]);
        await expect(lookUpSimilarArtists("", "Air")).resolves.toHaveLength(2);
    });

    it("asks again after an empty list", async () => {
        mockList.mockResolvedValueOnce([]);
        await expect(lookUpSimilarArtists("", "Air")).resolves.toEqual([]);
        await expect(lookUpSimilarArtists("", "Air")).resolves.toHaveLength(2);
    });

    it("reports a Last.fm outage when Deezer knows nobody", async () => {
        mockLastFm.mockRejectedValue(new Error("down"));
        mockSearch.mockResolvedValue([]);
        await expect(lookUpSimilarArtists("", "Air")).rejects.toThrow("down");
    });
});
