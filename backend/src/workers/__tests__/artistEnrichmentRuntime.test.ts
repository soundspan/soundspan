import { Prisma } from "@prisma/client";

describe("artistEnrichment runtime", () => {
    function setupRuntime() {
        jest.resetModules();

        const prisma = {
            artist: {
                update: jest.fn().mockResolvedValue({}),
                findUnique: jest.fn().mockResolvedValue(null),
                findFirst: jest.fn().mockResolvedValue(null),
            },
            album: {
                findMany: jest.fn().mockResolvedValue([]),
                update: jest.fn().mockResolvedValue({}),
            },
            similarArtist: {
                deleteMany: jest.fn().mockResolvedValue({}),
                upsert: jest.fn().mockResolvedValue({}),
                createMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
            $transaction: jest.fn((steps: Promise<unknown>[]) =>
                Promise.all(steps),
            ),
        };

        const logger = {
            debug: jest.fn(),
            error: jest.fn(),
            child: jest.fn(),
        };
        logger.child.mockReturnValue(logger);

        const wikidataService = {
            getArtistInfo: jest.fn().mockResolvedValue(null),
        };
        const lastFmService = {
            getArtistInfo: jest.fn().mockResolvedValue(null),
            getSimilarArtists: jest.fn().mockResolvedValue([]),
            lookUpSimilarArtists: jest.fn().mockResolvedValue([]),
            getAlbumInfo: jest.fn().mockResolvedValue(null),
        };
        const artistImageResolver = {
            resolveArtistImage: jest.fn().mockResolvedValue(null),
        };
        const albumCoverResolver = {
            resolveAlbumCover: jest.fn().mockResolvedValue(null),
        };
        const musicBrainzService = {
            searchArtist: jest.fn().mockResolvedValue([]),
            getReleaseGroups: jest.fn().mockResolvedValue([]),
            getReleaseGroup: jest.fn().mockResolvedValue(null),
            getRelease: jest.fn().mockResolvedValue(null),
        };
        const redisClient = {
            setEx: jest.fn().mockResolvedValue(undefined),
        };
        const imageStorage = {
            downloadAndStoreImage: jest.fn().mockResolvedValue(null),
            isNativePath: jest.fn().mockReturnValue(false),
        };

        jest.doMock("../../utils/db", () => ({ prisma }));
        jest.doMock("../../utils/logger", () => ({ logger }));
        jest.doMock("../../services/wikidata", () => ({ wikidataService }));
        jest.doMock("../../services/lastfm", () => ({ lastFmService }));
        jest.doMock("../../services/musicData/similarArtists", () => ({
            getSimilarArtists: lastFmService.getSimilarArtists,
            lookUpSimilarArtists: lastFmService.lookUpSimilarArtists,
        }));
        jest.doMock("../../services/musicData/genres", () => ({
            findArtistGenres: jest.fn().mockResolvedValue([]),
            findAlbumGenres: jest.fn().mockResolvedValue([]),
        }));
        jest.doMock(
            "../../services/metadata/artistImageResolver",
            () => artistImageResolver,
        );
        jest.doMock(
            "../../services/metadata/albumCoverResolver",
            () => albumCoverResolver,
        );
        jest.doMock("../../utils/musicIds", () => ({
            isRealArtistMbid: (value: unknown) =>
                typeof value === "string" && !value.startsWith("temp-"),
            rgMbidKind: (value: string) =>
                value.startsWith("federation:")
                    ? "federation"
                    : value.startsWith("remote:")
                      ? "remote"
                      : value.startsWith("temp-")
                        ? "temp"
                        : "musicbrainz",
        }));
        jest.doMock("../../services/musicbrainz", () => ({
            musicBrainzService,
        }));
        jest.doMock("../../utils/redis", () => ({ redisClient }));
        jest.doMock("../../services/imageStorage", () => imageStorage);

        const {
            enrichSimilarArtist,
            refreshSimilarArtists,
        } = require("../artistEnrichment");

        return {
            enrichSimilarArtist: enrichSimilarArtist as (
                artist: any,
            ) => Promise<void>,
            refreshSimilarArtists: refreshSimilarArtists as (
                artist: any,
            ) => Promise<boolean>,
            prisma,
            logger,
            wikidataService,
            lastFmService,
            artistImageResolver,
            albumCoverResolver,
            musicBrainzService,
            redisClient,
            imageStorage,
        };
    }

    afterEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
    });

    it("enriches an artist end-to-end with MBID upgrade, similarity links, album covers, and cache writes", async () => {
        const runtime = setupRuntime();

        runtime.musicBrainzService.searchArtist.mockResolvedValueOnce([
            { id: "real-mbid-1" },
        ]);
        runtime.prisma.artist.findUnique.mockImplementation(
            async ({ where }: any) => {
                if (where?.mbid === "real-mbid-1") return null;
                if (where?.mbid === "sim-mbid-1") return { id: "sim-artist-1" };
                return null;
            },
        );
        runtime.prisma.artist.findFirst.mockResolvedValueOnce({
            id: "sim-artist-2",
        });

        runtime.wikidataService.getArtistInfo.mockResolvedValueOnce({
            summary: "Wiki summary",
            heroUrl: "https://wiki/images/artist.jpg",
        });
        runtime.artistImageResolver.resolveArtistImage.mockResolvedValueOnce({
            url: "https://wiki/images/artist.jpg",
            source: "wikidata",
        });
        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce({
            tags: {
                tag: [{ name: "rock" }, { name: "indie" }],
            },
            image: [{ size: "large", "#text": "https://lastfm/artist.jpg" }],
        });
        runtime.lastFmService.lookUpSimilarArtists.mockResolvedValueOnce([
            { name: "Similar Artist 1", mbid: "sim-mbid-1", match: 0.95 },
            { name: "Similar Artist 2", match: 0.75 },
        ]);

        runtime.imageStorage.isNativePath.mockReturnValue(false);
        runtime.imageStorage.downloadAndStoreImage.mockResolvedValueOnce(
            "/images/artists/a1.jpg",
        );

        runtime.prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "album-1",
                rgMbid: "rg-1",
                title: "Album One",
                coverUrl: null,
                genres: [],
                label: "Existing Label",
                year: 2000,
                originalYear: 2000,
                artist: { name: "Artist One" },
            },
            {
                id: "album-2",
                rgMbid: null,
                title: "Album Two",
                coverUrl: null,
                genres: [],
                label: "Existing Label",
                year: 2000,
                originalYear: 2000,
                artist: { name: "Artist One" },
            },
        ]);
        runtime.albumCoverResolver.resolveAlbumCover.mockImplementation(
            async ({ albumTitle }: { albumTitle: string }) =>
                albumTitle === "Album One"
                    ? {
                          url: "https://covers/rg-1.jpg",
                          source: "coverartarchive",
                      }
                    : null,
        );

        const artist = {
            id: "a1",
            name: "Artist One",
            mbid: "temp-123",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        const updateCalls = runtime.prisma.artist.update.mock.calls.map(
            (call: any[]) => call[0],
        );
        expect(updateCalls).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    where: { id: "a1" },
                    data: { enrichmentStatus: "enriching" },
                }),
                expect.objectContaining({
                    where: { id: "a1" },
                    data: { mbid: "real-mbid-1" },
                }),
            ]),
        );

        const completedUpdate = updateCalls.find(
            (entry: any) => entry?.data?.enrichmentStatus === "completed",
        );
        expect(completedUpdate).toBeDefined();
        expect(completedUpdate.data).toEqual(
            expect.objectContaining({
                summary: "Wiki summary",
                heroUrl: "/images/artists/a1.jpg",
                genres: ["rock", "indie"],
                enrichmentStatus: "completed",
            }),
        );
        expect(completedUpdate.data.similarArtistsJson).toEqual([
            expect.objectContaining({
                name: "Similar Artist 1",
                mbid: "sim-mbid-1",
            }),
            expect.objectContaining({ name: "Similar Artist 2", mbid: null }),
        ]);

        expect(runtime.prisma.similarArtist.deleteMany).toHaveBeenCalledWith({
            where: { fromArtistId: "a1" },
        });
        expect(runtime.prisma.similarArtist.upsert).toHaveBeenCalledTimes(2);
        expect(
            runtime.albumCoverResolver.resolveAlbumCover,
        ).toHaveBeenCalledWith({
            artistName: "Artist One",
            albumTitle: "Album One",
            rgMbid: "rg-1",
        });
        expect(runtime.prisma.album.update).toHaveBeenCalledWith({
            where: { id: "album-1" },
            data: { coverUrl: "https://covers/rg-1.jpg" },
        });
        expect(runtime.redisClient.setEx).toHaveBeenCalledWith(
            "hero:a1",
            7 * 24 * 60 * 60,
            "/images/artists/a1.jpg",
        );
        expect(
            runtime.artistImageResolver.resolveArtistImage,
        ).toHaveBeenCalledWith({
            artistName: "Artist One",
            mbid: "real-mbid-1",
        });
    });

    it("uses a native hero path without attempting local download", async () => {
        const runtime = setupRuntime();

        runtime.wikidataService.getArtistInfo.mockResolvedValueOnce({
            summary: "Native hero from wikidata",
            heroUrl: "/assets/artist/native-cover.jpg",
        });
        runtime.artistImageResolver.resolveArtistImage.mockResolvedValueOnce({
            url: "/assets/artist/native-cover.jpg",
            source: "wikidata",
        });
        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce({
            tags: { tag: [{ name: "ambient" }] },
        });
        runtime.imageStorage.isNativePath.mockReturnValueOnce(true);

        const artist = {
            id: "a8",
            name: "Native Hero Artist",
            mbid: "real-native-mbid",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(runtime.imageStorage.isNativePath).toHaveBeenCalledWith(
            "/assets/artist/native-cover.jpg",
        );
        expect(
            runtime.imageStorage.downloadAndStoreImage,
        ).not.toHaveBeenCalled();

        const completed = runtime.prisma.artist.update.mock.calls
            .map((call: any[]) => call[0] as any)
            .find((call) => call?.data?.enrichmentStatus === "completed");
        expect(completed).toBeDefined();
        expect(completed.data).toEqual(
            expect.objectContaining({
                summary: "Native hero from wikidata",
                heroUrl: "/assets/artist/native-cover.jpg",
                genres: ["ambient"],
                enrichmentStatus: "completed",
            }),
        );
        expect(runtime.redisClient.setEx).toHaveBeenCalledWith(
            "hero:a8",
            7 * 24 * 60 * 60,
            "/assets/artist/native-cover.jpg",
        );
    });

    it("continues when MBID update races with a unique conflict", async () => {
        const runtime = setupRuntime();

        runtime.musicBrainzService.searchArtist.mockResolvedValueOnce([
            { id: "real-mbid-2" },
        ]);
        runtime.prisma.artist.findUnique.mockResolvedValueOnce(null);
        runtime.prisma.artist.update.mockImplementation(
            async ({ data }: any) => {
                if (data?.mbid === "real-mbid-2") {
                    const error: any = new Error(
                        "Unique constraint failed on `mbid`",
                    );
                    error.code = "P2002";
                    throw error;
                }
                return {};
            },
        );

        const artist = {
            id: "a2",
            name: "Artist Two",
            mbid: "temp-456",
        } as any;
        await expect(
            runtime.enrichSimilarArtist(artist),
        ).resolves.toBeUndefined();

        const completedCall = runtime.prisma.artist.update.mock.calls.find(
            (call: any[]) => call?.[0]?.data?.enrichmentStatus === "completed",
        );
        expect(completedCall).toBeDefined();
    });

    it("skips similar-artist persistence when local lookup does not resolve a match", async () => {
        const runtime = setupRuntime();

        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce({
            bio: { summary: "Bio summary for missing similar artist" },
            tags: { tag: [{ name: "electronic" }] },
        });
        runtime.lastFmService.lookUpSimilarArtists.mockResolvedValueOnce([
            {
                name: "Ghost Artist",
                mbid: "ghost-mbid",
                match: 0.83,
            },
        ]);
        runtime.prisma.artist.findUnique.mockResolvedValue(null);
        runtime.prisma.artist.findFirst.mockResolvedValue(null);

        const artist = {
            id: "a9",
            name: "Missing Similar Match",
            mbid: "real-missing-mbid",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(runtime.prisma.similarArtist.deleteMany).toHaveBeenCalledWith({
            where: { fromArtistId: "a9" },
        });
        expect(runtime.prisma.similarArtist.upsert).not.toHaveBeenCalled();

        const completed = runtime.prisma.artist.update.mock.calls
            .map((call: any[]) => call[0] as any)
            .find((call) => call?.data?.enrichmentStatus === "completed");
        expect(completed).toBeDefined();
        expect(completed.data.similarArtistsJson).toEqual([
            expect.objectContaining({
                name: "Ghost Artist",
                mbid: "ghost-mbid",
                match: 0.83,
            }),
        ]);
    });

    it("falls back to Last.fm summary and Deezer image when earlier sources miss", async () => {
        const runtime = setupRuntime();

        runtime.wikidataService.getArtistInfo.mockResolvedValueOnce(null);
        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce({
            bio: { summary: "Last.fm summary" },
            tags: { tag: [{ name: "electronic" }] },
            image: [
                {
                    size: "extralarge",
                    "#text":
                        "https://lastfm/2a96cbd8b46e442fc41c2b86b821562f-placeholder.jpg",
                },
            ],
        });
        runtime.artistImageResolver.resolveArtistImage.mockResolvedValueOnce({
            url: "https://deezer/images/artist.jpg",
            source: "deezer",
        });
        runtime.imageStorage.isNativePath.mockReturnValue(false);
        runtime.imageStorage.downloadAndStoreImage.mockResolvedValueOnce(null);

        const artist = {
            id: "a3",
            name: "Artist Three",
            mbid: "real-artist-mbid",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(
            runtime.artistImageResolver.resolveArtistImage,
        ).toHaveBeenCalledWith({
            artistName: "Artist Three",
            mbid: "real-artist-mbid",
        });
        expect(runtime.imageStorage.downloadAndStoreImage).toHaveBeenCalledWith(
            "https://deezer/images/artist.jpg",
            "a3",
            "artist",
        );

        const completedCall = runtime.prisma.artist.update.mock.calls
            .map((c: any[]) => c[0])
            .find(
                (entry: any) => entry?.data?.enrichmentStatus === "completed",
            );
        expect(completedCall.data).toEqual(
            expect.objectContaining({
                summary: "Last.fm summary",
                heroUrl: "https://deezer/images/artist.jpg",
                genres: ["electronic"],
            }),
        );
    });

    it("skips MBID overwrite when a resolved MBID is already owned by another artist", async () => {
        const runtime = setupRuntime();

        runtime.musicBrainzService.searchArtist.mockResolvedValueOnce([
            { id: "already-taken-mbid" },
        ]);
        runtime.prisma.artist.findUnique.mockImplementation(
            async ({ where }: any) => {
                if (where?.mbid === "already-taken-mbid") {
                    return { id: "other-artist-id" };
                }
                return null;
            },
        );

        const artist = {
            id: "a5",
            name: "Shared Mbid Artist",
            mbid: "temp-shared",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(runtime.prisma.artist.update).toHaveBeenCalledWith({
            where: { id: "a5" },
            data: { enrichmentStatus: "enriching" },
        });

        expect(runtime.prisma.artist.update).not.toHaveBeenCalledWith({
            where: { id: "a5" },
            data: { mbid: "already-taken-mbid" },
        });

        const completed = runtime.prisma.artist.update.mock.calls
            .map((call: any[]) => call[0] as any)
            .find((call) => call?.data?.enrichmentStatus === "completed");
        expect(completed).toBeDefined();
        // Nothing was found, so the stored text stays.
        expect(completed.data).not.toHaveProperty("summary");
        expect(completed.data).not.toHaveProperty("heroUrl");

        expect(runtime.lastFmService.getArtistInfo).toHaveBeenCalledWith(
            "Shared Mbid Artist",
            "already-taken-mbid",
        );
    });

    it("continues when Last.fm similar artist lookup fails", async () => {
        const runtime = setupRuntime();

        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce({
            bio: { summary: "Artist bio summary" },
            image: [
                { size: "extralarge", "#text": "https://lastfm/artist.jpg" },
            ],
            tags: { tag: [{ name: "rock" }, { name: "metal" }] },
        });
        runtime.lastFmService.lookUpSimilarArtists.mockRejectedValueOnce(
            new Error("similar lookup failed"),
        );

        const artist = {
            id: "a6",
            name: "Similar Fail Artist",
            mbid: "real-similar-mbid",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        const completed = runtime.prisma.artist.update.mock.calls
            .map((call: any[]) => call[0] as any)
            .find((call) => call?.data?.enrichmentStatus === "completed");
        expect(completed).toBeDefined();
        expect(completed.data.summary).toBe("Artist bio summary");
        // The stored list survives a failed lookup.
        expect(completed.data).not.toHaveProperty("similarArtistsJson");
        expect(runtime.prisma.similarArtist.deleteMany).not.toHaveBeenCalled();
        expect(runtime.prisma.similarArtist.upsert).not.toHaveBeenCalled();
    });

    it("skips album persistence when the album cover resolver misses", async () => {
        const runtime = setupRuntime();

        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce({
            bio: { summary: "Bio summary with genres" },
            image: [
                { size: "extralarge", "#text": "https://lastfm/artist.jpg" },
            ],
            tags: { tag: [{ name: "rock" }] },
        });
        runtime.prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "owned-album-1",
                rgMbid: "rg-cover-miss",
                title: "Missing cover",
                artist: { name: "Album Cover Miss" },
            },
        ]);
        runtime.albumCoverResolver.resolveAlbumCover.mockResolvedValueOnce(
            null,
        );

        const artist = {
            id: "a7",
            name: "Album Cover Miss",
            mbid: "real-album-cover-mbid",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(
            runtime.albumCoverResolver.resolveAlbumCover,
        ).toHaveBeenCalledWith({
            artistName: "Album Cover Miss",
            albumTitle: "Missing cover",
            rgMbid: "rg-cover-miss",
        });
        expect(runtime.prisma.album.update).not.toHaveBeenCalled();
        const completed = runtime.prisma.artist.update.mock.calls
            .map((call: any[]) => call[0] as any)
            .find((call) => call?.data?.enrichmentStatus === "completed");
        expect(completed).toBeDefined();
        expect(completed.data.summary).toBe("Bio summary with genres");
        expect(completed.data.genres).toEqual(["rock"]);
    });

    it("persists album genres, label, and release years during the scheduled album pass", async () => {
        const runtime = setupRuntime();

        runtime.prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "album-fields-1",
                rgMbid: null,
                title: "Album Fields",
                coverUrl: null,
                genres: null,
                label: null,
                year: null,
                originalYear: null,
                artist: {
                    name: "Album Fields Artist",
                    mbid: "11111111-1111-4111-8111-111111111111",
                },
            },
        ]);
        runtime.musicBrainzService.getReleaseGroups.mockResolvedValueOnce([
            {
                id: "22222222-2222-4222-8222-222222222222",
                title: "Album Fields",
                "primary-type": "Album",
                "first-release-date": "2004-03-02",
            },
        ]);
        runtime.musicBrainzService.getReleaseGroup.mockResolvedValueOnce({
            releases: [{ id: "33333333-3333-4333-8333-333333333333" }],
        });
        runtime.musicBrainzService.getRelease.mockResolvedValueOnce({
            "label-info": [{ label: { name: "Scheduled Label" } }],
        });
        runtime.lastFmService.getAlbumInfo.mockResolvedValueOnce({
            tags: {
                tag: [
                    { name: "one" },
                    { name: "two" },
                    { name: "three" },
                    { name: "four" },
                    { name: "five" },
                    { name: "six" },
                ],
            },
        });

        const artist = {
            id: "artist-fields-1",
            name: "Album Fields Artist",
            mbid: "11111111-1111-4111-8111-111111111111",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(runtime.prisma.album.update).toHaveBeenCalledWith({
            where: { id: "album-fields-1" },
            data: expect.objectContaining({
                rgMbid: "22222222-2222-4222-8222-222222222222",
                genres: ["one", "two", "three", "four", "five"],
                label: "Scheduled Label",
                year: 2004,
                originalYear: 2004,
            }),
        });
    });

    it("keeps scheduled album provider work within three-item batches", async () => {
        const runtime = setupRuntime();
        runtime.prisma.album.findMany.mockResolvedValueOnce(
            ["one", "two", "three", "four"].map((suffix) => ({
                id: `album-${suffix}`,
                rgMbid: `remote:${suffix}`,
                title: `Album ${suffix}`,
                coverUrl: null,
                genres: null,
                label: null,
                year: null,
                originalYear: null,
                artist: {
                    name: "Batch Artist",
                    mbid: "11111111-1111-4111-8111-111111111111",
                },
            })),
        );

        let signalFirstBatch: (() => void) | undefined;
        let signalSecondBatch: (() => void) | undefined;
        const firstBatchStarted = new Promise<void>((resolve) => {
            signalFirstBatch = resolve;
        });
        const secondBatchStarted = new Promise<void>((resolve) => {
            signalSecondBatch = resolve;
        });
        const releases: Array<() => void> = [];
        let active = 0;
        let maximumActive = 0;
        runtime.lastFmService.getAlbumInfo.mockImplementation(
            () =>
                new Promise<null>((resolve) => {
                    active += 1;
                    maximumActive = Math.max(maximumActive, active);
                    releases.push(() => {
                        active -= 1;
                        resolve(null);
                    });
                    if (releases.length === 3) signalFirstBatch?.();
                    if (releases.length === 4) signalSecondBatch?.();
                }),
        );

        const artist = {
            id: "batch-artist",
            name: "Batch Artist",
            mbid: "11111111-1111-4111-8111-111111111111",
        } as any;
        const enrichment = runtime.enrichSimilarArtist(artist);

        await firstBatchStarted;
        expect(runtime.lastFmService.getAlbumInfo).toHaveBeenCalledTimes(3);
        expect(maximumActive).toBe(3);
        releases.slice(0, 3).forEach((release) => release());

        await secondBatchStarted;
        expect(runtime.lastFmService.getAlbumInfo).toHaveBeenCalledTimes(4);
        expect(maximumActive).toBe(3);
        releases[3]();
        await enrichment;
        expect(
            runtime.musicBrainzService.getReleaseGroups,
        ).not.toHaveBeenCalled();
        expect(
            runtime.musicBrainzService.getReleaseGroup,
        ).not.toHaveBeenCalled();
        expect(runtime.musicBrainzService.getRelease).not.toHaveBeenCalled();
    });

    it("skips federation release-group placeholders during cover enrichment", async () => {
        const runtime = setupRuntime();

        runtime.prisma.album.findMany.mockResolvedValueOnce([
            {
                id: "federated-album",
                rgMbid: "federation:peer:album",
                title: "Federated Album",
                artist: { name: "Federated Artist" },
            },
        ]);

        const artist = {
            id: "federated-artist",
            name: "Federated Artist",
            mbid: "66666666-6666-4666-8666-666666666666",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        expect(runtime.prisma.album.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    artistId: "federated-artist",
                    location: { in: ["LIBRARY", "DISCOVER", "REMOTE"] },
                }),
                select: expect.objectContaining({
                    id: true,
                    rgMbid: true,
                    title: true,
                }),
            }),
        );
        expect(
            runtime.albumCoverResolver.resolveAlbumCover,
        ).not.toHaveBeenCalled();
        expect(
            runtime.musicBrainzService.getReleaseGroup,
        ).not.toHaveBeenCalled();
        expect(runtime.prisma.album.update).not.toHaveBeenCalled();
    });

    it("continues when hero cache write fails after successful enrichment", async () => {
        const runtime = setupRuntime();

        runtime.wikidataService.getArtistInfo.mockResolvedValueOnce({
            summary: "Cache resilient summary",
            heroUrl: "https://images.example.com/artist-hero.jpg",
        });
        runtime.artistImageResolver.resolveArtistImage.mockResolvedValueOnce({
            url: "https://images.example.com/artist-hero.jpg",
            source: "wikidata",
        });
        runtime.lastFmService.getArtistInfo.mockResolvedValueOnce(null);
        runtime.imageStorage.isNativePath.mockReturnValue(false);
        runtime.imageStorage.downloadAndStoreImage.mockResolvedValueOnce(
            "/images/artists/a10.jpg",
        );
        runtime.redisClient.setEx.mockRejectedValueOnce(
            new Error("redis unavailable"),
        );

        const artist = {
            id: "a10",
            name: "Cache Fail Artist",
            mbid: "real-cache-fail",
        } as any;
        await runtime.enrichSimilarArtist(artist);

        const completed = runtime.prisma.artist.update.mock.calls
            .map((call: any[]) => call[0] as any)
            .find((call) => call?.data?.enrichmentStatus === "completed");
        expect(completed).toBeDefined();
        expect(completed.data.summary).toBe("Cache resilient summary");
        expect(completed.data.heroUrl).toBe("/images/artists/a10.jpg");
        expect(runtime.redisClient.setEx).toHaveBeenCalledWith(
            "hero:a10",
            7 * 24 * 60 * 60,
            "/images/artists/a10.jpg",
        );
    });

    it("marks enrichment failed and rethrows when completion write fails", async () => {
        const runtime = setupRuntime();

        runtime.prisma.artist.update.mockImplementation(
            async ({ data }: any) => {
                if (data?.enrichmentStatus === "completed") {
                    throw new Error("final write failed");
                }
                return {};
            },
        );

        const artist = { id: "a4", name: "Artist Four", mbid: "real-4" } as any;

        await expect(runtime.enrichSimilarArtist(artist)).rejects.toThrow(
            "final write failed",
        );

        expect(runtime.prisma.artist.update).toHaveBeenCalledWith({
            where: { id: "a4" },
            data: { enrichmentStatus: "failed" },
        });
        expect(runtime.logger.error).toHaveBeenCalledWith(
            "Artist enrichment failed for Artist Four",
            expect.objectContaining({ message: "final write failed" }),
        );
    });

    describe("refreshSimilarArtists", () => {
        const stored = [{ name: "Old", mbid: null, match: 0.5 }];
        const artist = {
            id: "a",
            name: "Air",
            mbid: "m",
            similarArtistsJson: stored,
        };

        it("stores a changed list and its links to local artists", async () => {
            const runtime = setupRuntime();
            runtime.lastFmService.lookUpSimilarArtists.mockResolvedValue([
                { name: "New", match: 0.9 },
            ]);
            runtime.prisma.artist.findFirst.mockResolvedValue({ id: "local" });
            expect(await runtime.refreshSimilarArtists(artist)).toBe(true);
            expect(runtime.prisma.artist.update).toHaveBeenCalledWith({
                where: { id: "a" },
                data: {
                    similarArtistsJson: [
                        { name: "New", mbid: null, match: 0.9 },
                    ],
                },
            });
            expect(
                runtime.prisma.similarArtist.createMany,
            ).toHaveBeenCalledWith({
                data: [{ fromArtistId: "a", toArtistId: "local", weight: 0.9 }],
                skipDuplicates: true,
            });
            const [steps] = runtime.prisma.$transaction.mock.calls[0];
            expect(steps).toHaveLength(3);
        });

        it.each([
            ["an unchanged list", [{ name: "Old", match: 0.5 }]],
            ["an empty lookup", []],
        ])("writes nothing for %s", async (_case, similar) => {
            const runtime = setupRuntime();
            runtime.lastFmService.lookUpSimilarArtists.mockResolvedValue(
                similar,
            );
            expect(await runtime.refreshSimilarArtists(artist)).toBe(false);
            expect(runtime.prisma.artist.update).not.toHaveBeenCalled();
            expect(
                runtime.prisma.similarArtist.deleteMany,
            ).not.toHaveBeenCalled();
        });

        it.each([
            ["temp-remote-air", ""],
            ["m", "m"],
        ])("asks Last.fm about id %p with %p", async (mbid, sent) => {
            const runtime = setupRuntime();
            await runtime.refreshSimilarArtists({ ...artist, mbid });
            expect(
                runtime.lastFmService.lookUpSimilarArtists,
            ).toHaveBeenCalledWith(sent, "Air");
        });

        it("keeps an id that the new list leaves out", async () => {
            const runtime = setupRuntime();
            const mbid = "f59c5520-5f46-4d2c-b2c4-822eabf53419";
            runtime.lastFmService.lookUpSimilarArtists.mockResolvedValue([
                { name: "Moby", match: 1 },
                { name: "ACDC", match: 0.3 },
            ]);
            await runtime.refreshSimilarArtists({
                ...artist,
                similarArtistsJson: [{ name: "AC/DC", mbid, match: 0.5 }],
            });
            expect(
                runtime.prisma.artist.update.mock.calls[0][0].data
                    .similarArtistsJson,
            ).toEqual([
                { name: "Moby", mbid: null, match: 1 },
                { name: "ACDC", mbid, match: 0.3 },
            ]);
        });

        it("keeps the stored list when the provider fails", async () => {
            const runtime = setupRuntime();
            runtime.lastFmService.lookUpSimilarArtists.mockRejectedValue(
                new Error("down"),
            );
            expect(await runtime.refreshSimilarArtists(artist)).toBe(false);
            expect(runtime.prisma.artist.update).not.toHaveBeenCalled();
        });
    });
});
