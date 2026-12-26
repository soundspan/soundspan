const mockLastFm = {
    getArtistTopTracks: jest.fn(),
    getArtistTopAlbums: jest.fn(),
    getTopAlbumsByTag: jest.fn(),
};
const mockSearch = jest.fn();
const mockList = jest.fn();
jest.mock("../../lastfm", () => ({ lastFmService: mockLastFm }));
const mockGenreAlbums = jest.fn();
jest.mock("../../listenBrainzMetadata", () => ({
    loadListenBrainzGenreAlbums: mockGenreAlbums,
}));
jest.mock("../../deezer", () => ({
    deezerService: { searchCatalog: mockSearch, readList: mockList },
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: { get: async () => null, setEx: async () => "OK" },
}));

import {
    getArtistTopAlbums,
    getArtistTopSongs,
    getGenreTopAlbums,
} from "../topMusic";

beforeEach(() => {
    jest.resetAllMocks();
    // The Last.fm client answers with an empty list when a call fails.
    for (const load of Object.values(mockLastFm)) load.mockResolvedValue([]);
    mockSearch.mockResolvedValue([{ id: 5, name: "Air", nb_fan: 9 }]);
});

describe("getArtistTopSongs", () => {
    it("prefers Last.fm", async () => {
        const songs = [{ name: "Sexy Boy", playcount: "12" }];
        mockLastFm.getArtistTopTracks.mockResolvedValue(songs);
        await expect(getArtistTopSongs("m", "Air", 10)).resolves.toEqual(songs);
        expect(mockLastFm.getArtistTopTracks).toHaveBeenCalledWith(
            "m",
            "Air",
            10,
        );
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it("reads Deezer songs in the form of Last.fm", async () => {
        mockList.mockResolvedValue([
            {
                title: "Sexy Boy",
                link: "https://www.deezer.com/track/1",
                duration: 298,
                album: { title: "Moon Safari" },
            },
            { title: "Alone", duration: 0, album: null },
        ]);
        await expect(getArtistTopSongs("", "Air", 10)).resolves.toEqual([
            {
                name: "Sexy Boy",
                url: "https://www.deezer.com/track/1",
                duration: "298",
                album: { "#text": "Moon Safari" },
            },
            { name: "Alone", url: null },
        ]);
        expect(mockList).toHaveBeenCalledWith(["artist", "5", "top"], {
            limit: 10,
        });
    });

    it("finds nothing during an outage", async () => {
        mockSearch.mockRejectedValue(new Error("down"));
        await expect(getArtistTopSongs("", "Air", 10)).resolves.toEqual([]);
    });
});

describe("getArtistTopAlbums", () => {
    it("sorts Deezer albums by fans and leaves out singles and EPs", async () => {
        mockList.mockResolvedValue([
            { title: "Talkie Walkie", record_type: "album", fans: 5 },
            { title: "Premiers", record_type: "ep", fans: 99 },
            { title: "Kelly", record_type: "single", fans: 99 },
            { title: "Moon Safari", record_type: "album", fans: 50 },
        ]);
        await expect(getArtistTopAlbums("", "Air", 5)).resolves.toEqual([
            { name: "Moon Safari", artist: { name: "Air" } },
            { name: "Talkie Walkie", artist: { name: "Air" } },
        ]);
        await expect(getArtistTopAlbums("", "Air", 1)).resolves.toHaveLength(1);
    });
});

describe("getGenreTopAlbums", () => {
    beforeEach(() => mockGenreAlbums.mockResolvedValue([]));
    beforeEach(() =>
        mockList.mockImplementation(async (path: readonly string[]) =>
            path[0] === "genre"
                ? [
                      { id: 0, name: "All" },
                      { id: 85, name: "Alternative" },
                      { id: 116, name: "Rap/Hip Hop" },
                      { id: 152, name: "Rock" },
                  ]
                : [
                      {
                          title: path.join("/"),
                          record_type: "album",
                          artist: { name: "X" },
                      },
                  ],
        ),
    );

    it("prefers ListenBrainz, which knows fine genres", async () => {
        const albums = [{ name: "Souvlaki", artist: { name: "Slowdive" } }];
        mockGenreAlbums.mockResolvedValue(albums);
        await expect(getGenreTopAlbums("shoegaze", 30)).resolves.toEqual(
            albums,
        );
        expect(mockList).not.toHaveBeenCalled();
    });

    it.each([
        ["Rock", 152],
        ["progressive rock", 152],
        ["indie rock", 85],
        ["hip hop", 116],
        ["trap", 116],
    ])("reads the chart that contains %s", async (genre, id) => {
        await expect(getGenreTopAlbums(genre, 30)).resolves.toEqual([
            { name: `chart/${id}/albums`, artist: { name: "X" } },
        ]);
    });

    it.each(["zouk", "all", "traphouse"])(
        "finds nothing for %s, which no genre contains",
        async (genre) => {
            await expect(getGenreTopAlbums(genre, 30)).resolves.toEqual([]);
        },
    );
});
