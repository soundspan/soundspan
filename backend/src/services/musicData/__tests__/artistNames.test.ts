const mockLastFm = jest.fn();
const mockSearch = jest.fn();
jest.mock("../../lastfm", () => ({
    lastFmService: { lookUpArtistCorrection: mockLastFm },
}));
jest.mock("../../deezer", () => ({
    deezerService: { searchCatalog: mockSearch },
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: async () => null, setEx: async () => "OK" },
}));

import { LastFmAccessError } from "../../lastfmAccess";
import { getArtistCorrection } from "../artistNames";

beforeEach(() => {
    jest.resetAllMocks();
    mockLastFm.mockRejectedValue(new LastFmAccessError("refused"));
    mockSearch.mockResolvedValue([{ id: 1, name: "Björk", nb_fan: 5 }]);
});

describe("getArtistCorrection", () => {
    it("trusts an answer of Last.fm, also when it knows nobody", async () => {
        mockLastFm.mockResolvedValue(null);
        await expect(getArtistCorrection("bjork")).resolves.toBeNull();
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it("writes accents as Deezer does", async () => {
        await expect(getArtistCorrection("bjork")).resolves.toEqual({
            corrected: true,
            canonicalName: "Björk",
        });
        await expect(getArtistCorrection("björk")).resolves.toMatchObject({
            corrected: false,
        });
    });

    it("does not guess at a typing error", async () => {
        await expect(getArtistCorrection("bjrok")).resolves.toBeNull();
    });

    it("corrects nothing when both services fail", async () => {
        mockLastFm.mockRejectedValue(new Error("down"));
        mockSearch.mockRejectedValue(new Error("down"));
        await expect(getArtistCorrection("bjork")).resolves.toBeNull();
    });
});
