const mockDeezerSearch = jest.fn();
const mockLastFm = {
    hasReadAccess: jest.fn(),
    lookUpArtistCorrection: jest.fn(),
    searchCatalogTracks: jest.fn(),
    searchCatalogArtists: jest.fn(),
    getBestImage: jest.fn(() => null),
};
const mockReadTidalSession = jest.fn();
const mockTidalSearch = jest.fn();
const mockTidalShared = jest.fn();
const mockYouTubeSearch = jest.fn();
const mockYouTubeEnabled = jest.fn();
const mockUserSettings = jest.fn();
const mockSystemSettings = jest.fn();
const cache = new Map<string, string>();
const mockRedisGet = jest.fn();
const mockRedis = { ready: true };

jest.mock("../../deezer", () => ({
    deezerService: { searchCatalog: mockDeezerSearch },
}));
jest.mock("../../lastfm", () => ({ lastFmService: mockLastFm }));
jest.mock("../../search", () => ({
    normalizeCacheQuery: (query: string) => query.trim().toLowerCase(),
}));
jest.mock("../../tidalCredentials", () => ({
    readTidalSession: mockReadTidalSession,
    TidalUnavailableError: class TidalUnavailableError extends Error {},
}));
jest.mock("../../tidalSharing", () => ({
    isTidalShared: mockTidalShared,
    SHARED_TIDAL_LISTENER: "shared-tidal-account",
}));
jest.mock("../../tidalStreaming", () => ({
    tidalStreamingService: {
        isEnabled: jest.fn(async () => true),
        search: mockTidalSearch,
    },
}));
jest.mock("../../youtubeMusic", () => ({
    ytMusicService: { searchCanonical: mockYouTubeSearch },
}));
jest.mock("../../youtubeMusicCredentials", () => ({
    isYtMusicEnabled: mockYouTubeEnabled,
}));
jest.mock("../../../utils/db", () => ({
    prisma: {
        userSettings: { findUnique: mockUserSettings },
        systemSettings: { findUnique: mockSystemSettings },
    },
}));
jest.mock("../../../utils/redis", () => ({
    redisClient: {
        get isReady() {
            return mockRedis.ready;
        },
        get: mockRedisGet,
        setEx: jest.fn(async (key: string, _ttl: number, value: string) => {
            cache.set(key, value);
        }),
    },
}));

import { BudgetExpiredError } from "../../../utils/withTimeout";
import { LastFmAccessError } from "../../lastfmAccess";
import { searchCatalog, type CatalogSearchRequest } from "../catalogSearch";
import { findDeezerSong } from "../deezerCatalog";

function request(
    provider: CatalogSearchRequest["provider"],
    changes: Partial<CatalogSearchRequest> = {},
): CatalogSearchRequest {
    return {
        provider,
        type: "songs",
        query: "Song",
        page: 1,
        userId: "user-1",
        ...changes,
    };
}

function deezerRow(id: number) {
    return {
        id,
        title: `Song ${id}`,
        artist: { name: "Artist" },
        album: { title: "Album", cover_medium: "https://img/cover.jpg" },
        duration: 200,
        isrc: "GBAYE9700105",
    };
}

function tidalReply(count: number) {
    return {
        tracks: Array.from({ length: count }, (_, index) => ({
            id: index + 1,
            title: `Song ${index + 1}`,
            artist: "Artist",
            album: { title: "Album" },
            duration: 200,
            isrc: null,
            thumbnailUrl: null,
        })),
        albums: [],
        artists: [
            { id: 5, name: "Artist", picture: "aa-bb" },
            { id: 6, name: "Unknown", picture: null },
        ],
    };
}

function serveTidalAs(listener: string | null) {
    mockReadTidalSession.mockImplementation(
        async (
            _userId: string,
            _ready: () => Promise<boolean>,
            load: (
                current: () => boolean,
                retired: AbortSignal,
                listener: string,
            ) => Promise<unknown>,
        ) =>
            listener
                ? load(() => true, new AbortController().signal, listener)
                : null,
    );
}

beforeEach(() => {
    jest.clearAllMocks();
    cache.clear();
    mockRedis.ready = true;
    mockTidalShared.mockResolvedValue(false);
    mockRedisGet.mockImplementation(async (key: string) => cache.get(key));
    mockLastFm.hasReadAccess.mockResolvedValue(true);
    mockLastFm.lookUpArtistCorrection.mockResolvedValue(null);
    mockYouTubeEnabled.mockResolvedValue(true);
    mockUserSettings.mockResolvedValue({ tidalOAuthJson: "grant-1" });
    mockSystemSettings.mockResolvedValue({
        tidalUserId: "42",
        tidalCountryCode: "US",
    });
    serveTidalAs("user-1");
});

afterEach(() => {
    jest.useRealTimers();
});

describe("Deezer", () => {
    it("maps songs and drops rows without a title or artist", async () => {
        mockDeezerSearch.mockResolvedValueOnce([
            deezerRow(1),
            { ...deezerRow(2), title: " " },
            { ...deezerRow(3), artist: null },
        ]);

        await expect(searchCatalog(request("deezer"))).resolves.toEqual({
            items: [
                {
                    provider: "deezer",
                    id: "deezer:1",
                    title: "Song 1",
                    artist: "Artist",
                    album: "Album",
                    durationSec: 200,
                    image: "https://img/cover.jpg",
                    isrc: "GBAYE9700105",
                    mbid: null,
                    listeners: null,
                },
            ],
            hasMore: false,
        });
    });

    it("asks for the requested page and reports more until the last page", async () => {
        const fullPage = Array.from({ length: 50 }, (_, i) => deezerRow(i + 1));
        mockDeezerSearch.mockResolvedValue(fullPage);

        const third = await searchCatalog(request("deezer", { page: 3 }));
        const last = await searchCatalog(request("deezer", { page: 6 }));

        expect(mockDeezerSearch).toHaveBeenNthCalledWith(1, "track", "Song", {
            limit: 50,
            index: 100,
        });
        expect(third?.hasMore).toBe(true);
        expect(last?.hasMore).toBe(false);
    });
});

describe("Last.fm", () => {
    it("is unavailable without an API key", async () => {
        mockLastFm.hasReadAccess.mockResolvedValue(false);

        await expect(searchCatalog(request("lastfm"))).resolves.toBeNull();
        expect(mockLastFm.searchCatalogTracks).not.toHaveBeenCalled();
    });

    it("is unavailable when Last.fm refuses the key", async () => {
        mockLastFm.lookUpArtistCorrection.mockResolvedValue(null);
        mockLastFm.searchCatalogTracks.mockRejectedValue(
            new LastFmAccessError("refused"),
        );

        await expect(searchCatalog(request("lastfm"))).resolves.toBeNull();
    });

    it("shows each listener their own spelling of a cached search", async () => {
        mockLastFm.lookUpArtistCorrection.mockResolvedValue({
            corrected: true,
            canonicalName: "Björk",
        });
        mockLastFm.searchCatalogTracks.mockResolvedValue({
            rows: [],
            received: 0,
        });

        await searchCatalog(request("lastfm", { query: "bjork" }));
        const cached = await searchCatalog(
            request("lastfm", { query: "BJORK" }),
        );

        expect(mockLastFm.searchCatalogTracks).toHaveBeenCalledTimes(1);
        expect(cached?.alias?.original).toBe("BJORK");
    });

    it("searches the corrected spelling and reports it", async () => {
        mockLastFm.lookUpArtistCorrection.mockResolvedValue({
            corrected: true,
            canonicalName: "Of Mice & Men",
            mbid: "mbid-1",
        });
        mockLastFm.searchCatalogTracks.mockResolvedValueOnce({
            rows: [{ name: "Would", artist: "Of Mice & Men", listeners: "12" }],
            received: 50,
        });

        const page = await searchCatalog(
            request("lastfm", { query: "of mice", page: 2 }),
        );

        expect(mockLastFm.searchCatalogTracks).toHaveBeenCalledWith(
            "Of Mice & Men",
            { limit: 50, page: 2 },
        );
        expect(page).toMatchObject({
            items: [{ title: "Would", listeners: 12, durationSec: null }],
            hasMore: true,
            alias: {
                original: "of mice",
                canonical: "Of Mice & Men",
                mbid: "mbid-1",
            },
        });
    });
});

describe("Last.fm failures", () => {
    it("does not cache a search whose spelling lookup failed", async () => {
        mockLastFm.lookUpArtistCorrection.mockRejectedValueOnce(
            new Error("timeout"),
        );

        await expect(searchCatalog(request("lastfm"))).rejects.toThrow();
        expect(mockLastFm.searchCatalogTracks).not.toHaveBeenCalled();
        expect(cache.size).toBe(0);
    });
});

describe("TIDAL", () => {
    it("is unavailable for a listener without an account", async () => {
        serveTidalAs(null);
        mockUserSettings.mockResolvedValue(null);

        await expect(searchCatalog(request("tidal"))).resolves.toBeNull();
        expect(mockTidalSearch).not.toHaveBeenCalled();
    });

    it("fails when a saved account does not open", async () => {
        serveTidalAs(null);
        const search = () => searchCatalog(request("tidal"));

        mockUserSettings.mockResolvedValue({ tidalOAuthJson: "saved" });
        await expect(search()).rejects.toThrow("did not open");
        mockUserSettings.mockResolvedValue({ tidalOAuthJson: null });
        await expect(search()).resolves.toBeNull();
        mockTidalShared.mockResolvedValue(true);
        await expect(search()).rejects.toThrow("did not open");
    });

    it("searches on the shared session and pages by offset", async () => {
        serveTidalAs("shared-tidal-account");
        mockTidalSearch.mockResolvedValueOnce(tidalReply(50));

        const page = await searchCatalog(request("tidal", { page: 2 }));

        expect(mockTidalSearch).toHaveBeenCalledWith(
            "shared-tidal-account",
            "Song",
            { limit: 50, offset: 50 },
        );
        expect(page?.items[0]).toMatchObject({
            id: "tidal:1",
            tidalTrackId: 1,
        });
        expect(page?.hasMore).toBe(true);
    });

    it("adds the version to the title, so a remix is not taken for the original", async () => {
        const [track] = tidalReply(1).tracks;
        mockTidalSearch.mockResolvedValueOnce({
            artists: [],
            albums: [],
            tracks: [
                { ...track, version: "Remix" },
                { ...track, id: 2, title: "Song (Live)", version: "Live" },
                { ...track, id: 3, version: null },
                { ...track, id: 4, title: "Alive", version: "Live" },
            ],
        });

        const page = await searchCatalog(request("tidal"));

        expect(page?.items).toMatchObject([
            { title: "Song 1 (Remix)" },
            { title: "Song (Live)" },
            { title: "Song 1" },
            { title: "Alive (Live)" },
        ]);
    });

    it("never serves one session's results to another session", async () => {
        mockTidalSearch.mockResolvedValue(tidalReply(1));

        await searchCatalog(request("tidal"));
        await searchCatalog(request("tidal"));
        serveTidalAs("user-2");
        await searchCatalog(request("tidal", { userId: "user-2" }));

        expect(
            mockTidalSearch.mock.calls.map(([listener]) => listener),
        ).toEqual(["user-1", "user-2"]);
    });

    it("searches again after the listener or the admin links another account", async () => {
        mockTidalSearch.mockResolvedValue(tidalReply(1));

        await searchCatalog(request("tidal"));
        mockUserSettings.mockResolvedValue({ tidalOAuthJson: "grant-2" });
        await searchCatalog(request("tidal"));
        expect(mockTidalSearch).toHaveBeenCalledTimes(2);

        serveTidalAs("shared-tidal-account");
        await searchCatalog(request("tidal"));
        mockSystemSettings.mockResolvedValue({
            tidalUserId: "42",
            tidalCountryCode: "NZ",
        });
        await searchCatalog(request("tidal"));
        expect(mockTidalSearch).toHaveBeenCalledTimes(4);
        expect([...cache.keys()].join()).not.toContain("grant");
    });

    it("maps artist pictures and drops nameless artists", async () => {
        mockTidalSearch.mockResolvedValueOnce(tidalReply(0));

        const page = await searchCatalog(request("tidal", { type: "artists" }));

        expect(page?.items).toEqual([
            {
                provider: "tidal",
                id: "tidal:5",
                name: "Artist",
                image: "https://resources.tidal.com/images/aa/bb/320x320.jpg",
                mbid: null,
                listeners: null,
            },
        ]);
    });
});

describe("YouTube Music", () => {
    const song = (index: number) => ({
        providerTrackId: `video-${index}`,
        title: `Song ${index}`,
        artistName: { 25: "Unknown Artist", 26: "Unknown" }[index] ?? "Artist",
        albumTitle: null,
        durationSec: 200,
        thumbnailUrl: null,
    });

    it("is unavailable while the integration is off", async () => {
        mockYouTubeEnabled.mockResolvedValue(false);

        await expect(searchCatalog(request("youtube"))).resolves.toBeNull();
    });

    it("asks for a longer list and returns only its last page", async () => {
        mockYouTubeSearch.mockResolvedValueOnce({
            results: Array.from({ length: 40 }, (_, i) => song(i + 1)),
        });

        const page = await searchCatalog(request("youtube", { page: 2 }));

        expect(mockYouTubeSearch.mock.calls[0]?.[3]).toMatchObject({
            limit: 40,
        });
        expect(page?.items).toHaveLength(18);
        expect(page?.items[0]).toMatchObject({ youtubeVideoId: "video-21" });
        expect(page?.hasMore).toBe(true);

        mockYouTubeSearch.mockResolvedValueOnce({ results: [song(1)] });
        const short = await searchCatalog(
            request("youtube", { query: "rare" }),
        );
        expect(short?.hasMore).toBe(false);
    });

    it("refuses a page that names no artist at all", async () => {
        mockYouTubeSearch.mockResolvedValue({
            results: [{ ...song(1), artistName: "Unknown" }],
        });

        const search = () => searchCatalog(request("youtube"));
        await expect(search()).rejects.toThrow("no usable row");
        mockYouTubeSearch.mockResolvedValue({ results: [] });
        await expect(search()).resolves.toMatchObject({ items: [] });
    });
});

describe("albums", () => {
    it("reads Deezer albums page by page", async () => {
        mockDeezerSearch.mockResolvedValueOnce([
            {
                id: 9,
                title: "Record",
                artist: { name: "Artist" },
                cover_medium: "https://img/a.jpg",
                record_type: "EP",
                nb_tracks: 4,
            },
        ]);

        const page = await searchCatalog(
            request("deezer", { type: "albums", page: 2 }),
        );

        expect(mockDeezerSearch).toHaveBeenCalledWith("album", "Song", {
            limit: 50,
            index: 50,
        });
        expect(page?.items).toEqual([
            {
                provider: "deezer",
                id: "deezer:9",
                title: "Record",
                artist: "Artist",
                image: "https://img/a.jpg",
                kind: "ep",
                year: null,
                trackCount: 4,
            },
        ]);
    });

    it("maps TIDAL albums", async () => {
        mockTidalSearch.mockResolvedValueOnce({
            ...tidalReply(0),
            albums: [
                {
                    id: 3,
                    title: "Record",
                    artist: "Artist",
                    cover: "aa-bb",
                    type: "ALBUM",
                    releaseDate: "1997-05-21",
                    numberOfTracks: 12,
                },
            ],
        });

        const page = await searchCatalog(request("tidal", { type: "albums" }));

        expect(page?.items).toEqual([
            {
                provider: "tidal",
                id: "tidal:3",
                title: "Record",
                artist: "Artist",
                image: "https://resources.tidal.com/images/aa/bb/320x320.jpg",
                kind: "album",
                year: 1997,
                trackCount: 12,
            },
        ]);
    });

    it.each(["lastfm", "youtube"] as const)(
        "has no album results from %s",
        async (provider) => {
            await expect(
                searchCatalog(request(provider, { type: "albums" })),
            ).resolves.toEqual({ items: [], hasMore: false });
        },
    );
});

describe("caching and time limits", () => {
    it("reuses a cached page", async () => {
        mockDeezerSearch.mockResolvedValue([deezerRow(1)]);

        const first = await searchCatalog(request("deezer"));
        const second = await searchCatalog(
            request("deezer", { query: "song" }),
        );

        expect(second).toEqual(first);
        expect(mockDeezerSearch).toHaveBeenCalledTimes(1);
    });

    it("does not cache a failure", async () => {
        mockDeezerSearch
            .mockRejectedValueOnce(new Error("quota"))
            .mockResolvedValueOnce([deezerRow(1)]);

        await expect(searchCatalog(request("deezer"))).rejects.toThrow("quota");
        expect(cache.size).toBe(0);
        await expect(searchCatalog(request("deezer"))).resolves.toMatchObject({
            items: [{ id: "deezer:1" }],
        });
    });

    it("loads one page once for callers that arrive together", async () => {
        mockDeezerSearch.mockResolvedValue([deezerRow(1)]);

        await Promise.all([
            searchCatalog(request("deezer")),
            searchCatalog(request("deezer", { userId: "user-2" })),
        ]);

        expect(mockDeezerSearch).toHaveBeenCalledTimes(1);
    });

    it("asks TIDAL once for the songs and the albums of a search", async () => {
        mockTidalSearch.mockResolvedValue({ ...tidalReply(1), albums: [] });

        const [songs, albums] = await Promise.all([
            searchCatalog(request("tidal")),
            searchCatalog(request("tidal", { type: "albums" })),
        ]);
        expect(songs?.items).toHaveLength(1);
        expect(albums?.items).toEqual([]);
        expect(mockTidalSearch).toHaveBeenCalledTimes(1);

        await Promise.all([
            searchCatalog(request("tidal", { query: "one" })),
            searchCatalog(request("tidal", { query: "two", type: "albums" })),
        ]);
        expect(mockTidalSearch).toHaveBeenCalledTimes(3);
    });

    it("stops waiting after three seconds and keeps the late answer", async () => {
        jest.useFakeTimers();
        let answer: (rows: unknown[]) => void = () => undefined;
        mockDeezerSearch.mockReturnValueOnce(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );

        const slow = searchCatalog(request("deezer"));
        const outcome = expect(slow).rejects.toBeInstanceOf(BudgetExpiredError);
        await jest.advanceTimersByTimeAsync(3_000);
        await outcome;

        answer([deezerRow(1)]);
        await jest.advanceTimersByTimeAsync(0);
        await expect(searchCatalog(request("deezer"))).resolves.toMatchObject({
            items: [{ id: "deezer:1" }],
        });
        expect(mockDeezerSearch).toHaveBeenCalledTimes(1);
    });

    it("refuses new searches while too many loads run, but joins a running one", async () => {
        const release: ((rows: unknown[]) => void)[] = [];
        mockDeezerSearch.mockImplementation(
            () => new Promise((resolve) => release.push(resolve)),
        );
        const running = Array.from({ length: 20 }, (_, index) =>
            searchCatalog(request("deezer", { query: `song ${index}` })),
        );
        await new Promise((resolve) => setImmediate(resolve));

        await expect(
            searchCatalog(request("deezer", { query: "one more" })),
        ).rejects.toThrow("Too many catalog searches");
        const joined = searchCatalog(request("deezer", { query: "song 0" }));
        mockTidalSearch.mockResolvedValueOnce(tidalReply(1));
        await expect(searchCatalog(request("tidal"))).resolves.toBeTruthy();

        release.forEach((resolve) => resolve([]));
        await Promise.all([...running, joined]);
        expect(mockDeezerSearch).toHaveBeenCalledTimes(20);
    });

    it("does not queue cache commands while Redis reconnects", async () => {
        mockRedis.ready = false;
        mockDeezerSearch.mockResolvedValueOnce([deezerRow(1)]);

        await expect(searchCatalog(request("deezer"))).resolves.toBeTruthy();
        expect(mockRedisGet).not.toHaveBeenCalled();
        expect(cache.size).toBe(0);
    });

    it("searches without the cache when Redis fails", async () => {
        mockRedisGet.mockRejectedValueOnce(new Error("down"));
        mockDeezerSearch.mockResolvedValueOnce([deezerRow(1)]);

        await expect(searchCatalog(request("deezer"))).resolves.toMatchObject({
            items: [{ id: "deezer:1" }],
        });
    });
});

it("finds one known song on Deezer with a plain text search", async () => {
    mockDeezerSearch.mockResolvedValueOnce([deezerRow(1)]);
    await expect(findDeezerSong("Radiohead", "Creep")).resolves.toEqual([
        expect.objectContaining({ title: "Song 1", isrc: "GBAYE9700105" }),
    ]);
    expect(mockDeezerSearch).toHaveBeenCalledWith("track", "Radiohead Creep", {
        limit: 10,
        index: 0,
    });
});
