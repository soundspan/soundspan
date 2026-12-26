const mockListenBrainz = jest.fn();
const mockSearch = jest.fn();
const mockList = jest.fn();
jest.mock("../../listenBrainzMetadata", () => ({
    loadListenBrainzGenres: mockListenBrainz,
}));
jest.mock("../../deezer", () => ({
    deezerService: { searchCatalog: mockSearch, readList: mockList },
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: async () => null, setEx: async () => "OK" },
}));

import { findAlbumGenres, findArtistGenres } from "../genres";

const MBID = "cb67438a-7f50-4f2b-a6f1-2bb2729fd538";

beforeEach(() => {
    jest.resetAllMocks();
    mockListenBrainz.mockResolvedValue([]);
    mockSearch.mockResolvedValue([{ id: 5, name: "Air", nb_fan: 9 }]);
    mockList.mockImplementation(async (path: readonly string[]) =>
        path[0] === "genre"
            ? [
                  { id: 0, name: "All" },
                  { id: 106, name: "Electro" },
                  { id: 132, name: "Pop" },
              ]
            : [106, 132, 106, -1, 0].map((genre_id, index) => ({
                  title: `Album ${index}`,
                  genre_id,
              })),
    );
});

describe("findArtistGenres", () => {
    it("reads the voted genres of ListenBrainz", async () => {
        mockListenBrainz.mockResolvedValue(["downtempo"]);
        await expect(findArtistGenres("Air", MBID)).resolves.toEqual([
            "downtempo",
        ]);
        expect(mockListenBrainz).toHaveBeenCalledWith("artist", MBID);
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it("counts the genres of the Deezer albums otherwise", async () => {
        await expect(findArtistGenres("Air", MBID)).resolves.toEqual([
            "electro",
            "pop",
        ]);
    });

    it.each([null, "temp-air"])("asks no MusicBrainz id %s", async (mbid) => {
        await findArtistGenres("Air", mbid);
        expect(mockListenBrainz).not.toHaveBeenCalled();
    });

    it("finds nothing during an outage", async () => {
        mockListenBrainz.mockRejectedValue(new Error("down"));
        mockSearch.mockRejectedValue(new Error("down"));
        await expect(findArtistGenres("Air", MBID)).resolves.toEqual([]);
    });
});

describe("findAlbumGenres", () => {
    it("takes the genre of the Deezer album with that artist and title", async () => {
        mockSearch.mockResolvedValue([
            {
                title: "Moon Safari",
                genre_id: 132,
                artist: { name: "Cover Band" },
            },
            {
                title: "Moon Safari Live",
                genre_id: 132,
                artist: { name: "Air" },
            },
            { title: "Moon Safari", genre_id: 106, artist: { name: "AIR" } },
        ]);
        await expect(
            findAlbumGenres("Air", "Moon Safari", null),
        ).resolves.toEqual(["electro"]);
        await expect(
            findAlbumGenres("Air", "10 000 Hz", null),
        ).resolves.toEqual([]);
    });
});
