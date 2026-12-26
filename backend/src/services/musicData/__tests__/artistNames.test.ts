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

    it("keeps the artist whose name is written like that", async () => {
        mockSearch.mockResolvedValue([
            { id: 1, name: "H.E.R.", nb_fan: 1_500_000 },
            { id: 2, name: "Her", nb_fan: 90_000 },
        ]);
        await expect(getArtistCorrection("Her")).resolves.toMatchObject({
            corrected: false,
            canonicalName: "Her",
        });
    });

    it("prefers a vastly better known artist", async () => {
        mockSearch.mockResolvedValue([
            { id: 1, name: "Bjork", nb_fan: 4 },
            { id: 2, name: "Björk", nb_fan: 870_000 },
        ]);
        await expect(getArtistCorrection("bjork")).resolves.toMatchObject({
            canonicalName: "Björk",
        });
    });

    it("does not guess at a typing error", async () => {
        await expect(getArtistCorrection("bjrok")).resolves.toBeNull();
    });

    it("does not hold up a download for longer than three seconds", async () => {
        jest.useFakeTimers();
        mockSearch.mockReturnValue(new Promise(() => {}));
        const answer = getArtistCorrection("bjork");
        await jest.advanceTimersByTimeAsync(3000);
        await expect(answer).resolves.toBeNull();
        jest.useRealTimers();
    });

    it("corrects nothing when both services fail", async () => {
        mockLastFm.mockRejectedValue(new Error("down"));
        mockSearch.mockRejectedValue(new Error("down"));
        await expect(getArtistCorrection("bjork")).resolves.toBeNull();
    });
});
