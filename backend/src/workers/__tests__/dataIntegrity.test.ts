describe("dataIntegrity worker", () => {
    const originalEnv = process.env;

    afterEach(() => {
        process.env = originalEnv;
        jest.resetModules();
        jest.clearAllMocks();
    });

    function loadDataIntegrity(options?: { retryFirstCall?: boolean }) {
        class PrismaClientKnownRequestError extends Error {
            code: string;
            constructor(message: string, code: string) {
                super(message);
                this.code = code;
            }
        }
        class PrismaClientRustPanicError extends Error {}
        class PrismaClientUnknownRequestError extends Error {}

        const logger = {
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            child: jest.fn(),
        };
        logger.child.mockReturnValue(logger);
        const cleanupOrphanedLibraryEntities = jest.fn(async () => ({
            albumsDeleted: 0,
            artistsDeleted: 0,
        }));

        const discoverExclusionDeleteMany = jest
            .fn()
            .mockResolvedValue({ count: 1 });
        if (options?.retryFirstCall) {
            discoverExclusionDeleteMany
                .mockRejectedValueOnce(
                    new PrismaClientKnownRequestError(
                        "too many clients",
                        "P2037",
                    ),
                )
                .mockResolvedValueOnce({ count: 1 });
        }

        const prisma: Record<string, any> = {
            $connect: jest.fn(async () => undefined),
            discoverExclusion: {
                deleteMany: discoverExclusionDeleteMany,
            },
            discoveryTrack: {
                deleteMany: jest.fn(async () => ({ count: 2 })),
            },
            album: {
                findMany: jest
                    .fn()
                    .mockResolvedValueOnce([])
                    .mockResolvedValueOnce([])
                    .mockResolvedValueOnce([]),
                update: jest.fn(async () => undefined),
                delete: jest.fn(async () => undefined),
                deleteMany: jest.fn(async () => ({ count: 1 })),
                updateMany: jest.fn(async () => ({ count: 0 })),
            },
            ownedAlbum: {
                findFirst: jest.fn(async () => null),
                findMany: jest.fn(async () => []),
                deleteMany: jest.fn(async () => ({ count: 0 })),
            },
            discoveryAlbum: {
                findFirst: jest.fn(async () => null),
                findMany: jest.fn(async () => []),
            },
            downloadJob: {
                findMany: jest.fn(async () => []),
                deleteMany: jest.fn(async () => ({ count: 3 })),
            },
            artist: {
                findMany: jest
                    .fn()
                    .mockResolvedValueOnce([])
                    .mockResolvedValueOnce([]),
                findFirst: jest.fn(async () => null),
                delete: jest.fn(async () => undefined),
                deleteMany: jest.fn(async () => ({ count: 0 })),
            },
            similarArtist: {
                deleteMany: jest.fn(async () => ({ count: 0 })),
            },
            track: {
                deleteMany: jest.fn(async () => ({ count: 0 })),
            },
            $transaction: jest.fn(
                async (run: (transaction: unknown) => unknown) => run(prisma),
            ),
        };
        const promoteAlbumOwnership = jest.fn(async () => undefined);
        const updateArtistCountsInBatches = jest.fn(async () => ({
            updated: 0,
            failed: 0,
        }));

        jest.doMock("../../utils/logger", () => ({ logger }));
        jest.doMock("../../utils/db", () => ({ prisma }));
        jest.doMock("../../config", () => ({
            config: { workers: { providerTrackRetentionDays: 30 } },
        }));
        jest.doMock("../../services/albumOwnershipPromotion", () => ({
            DISCOVERY_LIKED_OWNERSHIP_SOURCE: "discovery_liked",
            promoteAlbumOwnership,
        }));
        jest.doMock("../../services/artistCountsService", () => ({
            updateArtistCountsInBatches,
        }));
        jest.doMock("../../services/libraryOrphanCleanup", () => ({
            cleanupOrphanedLibraryEntities,
        }));
        const Prisma = {
            PrismaClientKnownRequestError,
            PrismaClientRustPanicError,
            PrismaClientUnknownRequestError,
        };

        jest.doMock("@prisma/client", () => ({ Prisma }));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const module = require("../dataIntegrity");

        return {
            module,
            prisma,
            logger,
            cleanupOrphanedLibraryEntities,
            promoteAlbumOwnership,
            updateArtistCountsInBatches,
        };
    }

    it("runs integrity cleanup and returns expected report", async () => {
        const { module, prisma } = loadDataIntegrity();

        await expect(module.runDataIntegrityCheck()).resolves.toEqual({
            expiredExclusions: 1,
            orphanedDiscoveryTracks: 2,
            releasedAlbums: 0,
            mislocatedAlbums: 0,
            orphanedAlbums: 0,
            consolidatedArtists: 0,
            orphanedArtists: 0,
            oldDownloadJobs: 3,
        });

        expect(prisma.discoverExclusion.deleteMany).toHaveBeenCalled();
        expect(prisma.discoveryTrack.deleteMany).toHaveBeenCalled();
        expect(prisma.downloadJob.deleteMany).toHaveBeenCalled();
    });

    it("handles zero-count cleanup paths without positive-count side effects", async () => {
        const { module, prisma } = loadDataIntegrity();
        (
            prisma.discoverExclusion.deleteMany as jest.Mock
        ).mockResolvedValueOnce({
            count: 0,
        });
        (prisma.discoveryTrack.deleteMany as jest.Mock).mockResolvedValueOnce({
            count: 0,
        });
        (prisma.downloadJob.deleteMany as jest.Mock).mockResolvedValueOnce({
            count: 0,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual({
            expiredExclusions: 0,
            orphanedDiscoveryTracks: 0,
            releasedAlbums: 0,
            mislocatedAlbums: 0,
            orphanedAlbums: 0,
            consolidatedArtists: 0,
            orphanedArtists: 0,
            oldDownloadJobs: 0,
        });
    });

    it("retries transient prisma failures and reconnects before succeeding", async () => {
        const { module, prisma, logger } = loadDataIntegrity({
            retryFirstCall: true,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                expiredExclusions: 1,
            }),
        );

        expect(prisma.$connect).toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "runDataIntegrityCheck.discoverExclusion.deleteMany failed",
            ),
            { code: "P2037" },
        );
    });

    it("fixes mislocated discovery albums when no protected ownership exists", async () => {
        const { module, prisma } = loadDataIntegrity();

        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([
            {
                discoveryBatchId: "batch-1",
                status: "completed",
                metadata: {
                    albumTitle: "Discovery Album",
                    artistName: "Discovery Artist",
                    artistMbid: "artist-mbid-1",
                },
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([]) // discover albums
            .mockResolvedValueOnce([
                {
                    id: "album-1",
                    title: "Discovery Album",
                    rgMbid: "rg-1",
                    location: "LIBRARY",
                    artistId: "artist-1",
                    artist: { name: "Discovery Artist", mbid: "artist-mbid-1" },
                },
            ]) // library albums
            .mockResolvedValueOnce([]); // empty albums
        (prisma.ownedAlbum.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.discoveryAlbum.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.album.updateMany as jest.Mock).mockResolvedValueOnce({
            count: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 1,
            }),
        );

        expect(prisma.album.updateMany).toHaveBeenCalledWith({
            where: { id: { in: ["album-1"] }, location: "LIBRARY" },
            data: { location: "DISCOVER" },
        });
        expect(prisma.ownedAlbum.deleteMany).toHaveBeenCalledWith({
            where: {
                rgMbid: { in: ["rg-1"] },
                source: { not: "native_scan" },
            },
        });
    });

    it("keeps library album unchanged when artist has protected owned content", async () => {
        const { module, prisma } = loadDataIntegrity();

        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([
            {
                discoveryBatchId: "batch-1",
                status: "completed",
                metadata: {
                    albumTitle: "Discovery Album",
                    artistName: "Discovery Artist",
                },
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([]) // discover albums
            .mockResolvedValueOnce([
                {
                    id: "album-1",
                    title: "Discovery Album",
                    rgMbid: "rg-1",
                    location: "LIBRARY",
                    artistId: "artist-1",
                    artist: { name: "Discovery Artist", mbid: "artist-mbid-1" },
                },
            ]) // library albums
            .mockResolvedValueOnce([]); // empty albums
        (prisma.ownedAlbum.findMany as jest.Mock).mockResolvedValueOnce([
            { artistId: "artist-1" },
        ]);
        (prisma.album.updateMany as jest.Mock).mockResolvedValueOnce({
            count: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 0,
            }),
        );

        expect(prisma.album.updateMany).not.toHaveBeenCalled();
    });

    it("delegates orphaned parent deletion to shared tombstone-aware cleanup", async () => {
        const { module, prisma, cleanupOrphanedLibraryEntities } =
            loadDataIntegrity();

        (prisma.album.findMany as jest.Mock).mockReset().mockResolvedValue([]);
        cleanupOrphanedLibraryEntities.mockResolvedValueOnce({
            albumsDeleted: 1,
            artistsDeleted: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                orphanedAlbums: 1,
                orphanedArtists: 1,
            }),
        );

        expect(prisma.album.deleteMany).not.toHaveBeenCalled();
        expect(cleanupOrphanedLibraryEntities).toHaveBeenCalledWith(
            expect.any(Date),
        );
    });

    it("returns albums without a download to the library and keeps their songs", async () => {
        const {
            module,
            prisma,
            promoteAlbumOwnership,
            updateArtistCountsInBatches,
        } = loadDataIntegrity();
        const album = {
            id: "discover-album-1",
            title: "Greatest Hits",
            rgMbid: "rg-hits",
            artistId: "artist-1",
            artist: { name: "Library Artist", mbid: null },
        };
        const moved = {
            ...album,
            id: "discover-album-2",
            artistId: "artist-2",
        };
        prisma.album.findMany
            .mockReset()
            .mockResolvedValueOnce([album, moved]) // discover albums
            .mockResolvedValue([]); // library albums
        prisma.album.updateMany
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 }); // a scan was faster

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({ releasedAlbums: 1 }),
        );

        expect(prisma.album.findMany.mock.calls[0][0].where).toEqual({
            location: "DISCOVER",
            tracks: {
                some: { origin: "LOCAL", removedAt: null },
                none: { OR: expect.any(Array) },
            },
        });
        expect(prisma.discoveryAlbum.findMany.mock.calls[0][0].where).toEqual(
            expect.objectContaining({ lidarrAlbumId: { not: null } }),
        );
        expect(promoteAlbumOwnership.mock.calls).toEqual([
            [prisma, album, "native_scan"],
        ]);
        expect(updateArtistCountsInBatches).toHaveBeenCalledWith(["artist-1"]);
        expect(prisma.track.deleteMany).not.toHaveBeenCalled();
    });

    it("keeps an album in discovery when its job started during the check", async () => {
        const { module, prisma } = loadDataIntegrity();
        let albumsRead = false;
        prisma.album.findMany.mockReset().mockImplementation(async () => {
            if (albumsRead) return [];
            albumsRead = true;
            return [
                {
                    id: "new-download",
                    title: "Evergreen",
                    rgMbid: "rg-evergreen",
                    artistId: "artist-1",
                    artist: { name: "Broods", mbid: null },
                },
            ];
        });
        prisma.downloadJob.findMany.mockImplementation(async () =>
            albumsRead
                ? [{ id: "job", metadata: { artistName: "Broods" } }]
                : [],
        );

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({ releasedAlbums: 0 }),
        );
        expect(prisma.album.updateMany).not.toHaveBeenCalled();
    });

    it("consolidates duplicate artists and lets shared cleanup delete the orphan", async () => {
        const { module, prisma, cleanupOrphanedLibraryEntities } =
            loadDataIntegrity();

        (prisma.artist.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([
                {
                    id: "temp-artist-1",
                    name: "Artist Name",
                    normalizedName: "artist name",
                },
            ]); // temp artists
        (prisma.artist.findMany as jest.Mock).mockResolvedValueOnce([
            {
                id: "real-artist-1",
                normalizedName: "artist name",
            },
        ]);
        cleanupOrphanedLibraryEntities.mockResolvedValueOnce({
            albumsDeleted: 0,
            artistsDeleted: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                consolidatedArtists: 1,
                orphanedArtists: 1,
            }),
        );

        expect(prisma.album.updateMany).toHaveBeenCalledWith({
            where: { artistId: "temp-artist-1" },
            data: { artistId: "real-artist-1" },
        });
        expect(prisma.artist.delete).not.toHaveBeenCalled();
        expect(cleanupOrphanedLibraryEntities).toHaveBeenCalled();
    });

    it("propagates non-retryable prisma failures without reconnect retries", async () => {
        const { module, prisma, logger } = loadDataIntegrity();

        (
            prisma.discoverExclusion.deleteMany as jest.Mock
        ).mockRejectedValueOnce(new Error("permission denied"));

        await expect(module.runDataIntegrityCheck()).rejects.toThrow(
            "permission denied",
        );
        expect(prisma.$connect).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalledWith(
            expect.stringContaining("[DataIntegrity/Prisma]"),
            expect.anything(),
        );
    });

    it("fixes mislocated albums via artist MBID matching path", async () => {
        const { module, prisma } = loadDataIntegrity();

        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([
            {
                discoveryBatchId: "batch-1",
                status: "completed",
                metadata: {
                    albumTitle: "Different Discovery Album",
                    artistName: "Different Discovery Artist",
                    artistMbid: "artist-mbid-match",
                },
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([]) // discover albums
            .mockResolvedValueOnce([
                {
                    id: "album-mbid-1",
                    title: "Unrelated Album",
                    rgMbid: "rg-mbid-1",
                    location: "LIBRARY",
                    artistId: "artist-1",
                    artist: {
                        name: "Unrelated Artist",
                        mbid: "artist-mbid-match",
                    },
                },
            ]) // library albums
            .mockResolvedValueOnce([]); // empty albums
        (prisma.ownedAlbum.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.discoveryAlbum.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.album.updateMany as jest.Mock).mockResolvedValueOnce({
            count: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 1,
            }),
        );
    });

    it("keeps downloaded albums in discovery", async () => {
        const { module, prisma } = loadDataIntegrity();
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([
                {
                    id: "discover-active-1",
                    title: "Still Active",
                    rgMbid: "rg-active-1",
                    artistId: "artist-active-1",
                    artist: { name: "Artist Active" },
                },
            ]) // discover albums
            .mockResolvedValueOnce([]) // library albums
            .mockResolvedValueOnce([]); // empty albums
        (prisma.discoveryAlbum.findFirst as jest.Mock).mockResolvedValueOnce({
            id: "active-record-1",
            status: "ACTIVE",
        });
        (prisma.discoveryAlbum.findMany as jest.Mock).mockResolvedValueOnce([
            {
                rgMbid: "rg-active-1",
                albumTitle: "Still Active",
                artistName: "Artist Active",
            },
        ]);
        (prisma.ownedAlbum.findFirst as jest.Mock).mockResolvedValueOnce(null);

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                orphanedAlbums: 0,
            }),
        );
        expect(prisma.album.updateMany).not.toHaveBeenCalled();
    });

    it("skips mislocation updates when discovery metadata is incomplete or unmatched", async () => {
        const { module, prisma } = loadDataIntegrity();

        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([
            {
                discoveryBatchId: "batch-empty",
                status: "completed",
                metadata: {},
            },
        ]);
        (prisma.discoveryAlbum.findMany as jest.Mock).mockResolvedValueOnce([
            {
                albumTitle: "Known Discovery Album",
                artistName: "Known Discovery Artist",
                artistMbid: null,
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([]) // discover albums
            .mockResolvedValueOnce([
                {
                    id: "album-no-match-1",
                    title: "Different Album",
                    rgMbid: "rg-no-match-1",
                    location: "LIBRARY",
                    artistId: "artist-no-match-1",
                    artist: { name: "Different Artist", mbid: undefined },
                },
            ]) // library albums
            .mockResolvedValueOnce([]); // empty albums

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 0,
            }),
        );
        expect(prisma.album.update).not.toHaveBeenCalled();
    });

    it("keeps a library album that only shares its title with a download", async () => {
        const { module, prisma } = loadDataIntegrity();
        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.discoveryAlbum.findMany as jest.Mock).mockResolvedValueOnce([
            {
                albumTitle: "Exact Discovery Title",
                artistName: "Discovery Artist",
                artistMbid: null,
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([]) // discover albums
            .mockResolvedValueOnce([
                {
                    id: "album-title-match-1",
                    title: "Exact Discovery Title",
                    rgMbid: "rg-title-match-1",
                    location: "LIBRARY",
                    artistId: "artist-title-match-1",
                    artist: { name: "Unrelated Artist", mbid: "" },
                },
            ]) // library albums
            .mockResolvedValueOnce([]); // empty albums
        (prisma.ownedAlbum.findFirst as jest.Mock).mockResolvedValueOnce(null);
        (prisma.discoveryAlbum.findFirst as jest.Mock).mockResolvedValueOnce(
            null,
        );

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 0,
            }),
        );
        expect(prisma.album.updateMany).not.toHaveBeenCalled();
    });

    it("uses DiscoveryAlbum table metadata to detect mislocated library albums", async () => {
        const { module, prisma } = loadDataIntegrity();

        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([]);
        (prisma.discoveryAlbum.findMany as jest.Mock).mockResolvedValueOnce([
            {
                albumTitle: "Discovery Album",
                artistName: "Discovery Artist",
                artistMbid: "artist-mbid-discovery-table",
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([]) // discover albums
            .mockResolvedValueOnce([
                {
                    id: "album-discovery-table-1",
                    title: "Unrelated Local Title",
                    rgMbid: "rg-discovery-table-1",
                    location: "LIBRARY",
                    artistId: "artist-discovery-table-1",
                    artist: {
                        name: "Unrelated Local Artist",
                        mbid: "artist-mbid-discovery-table",
                    },
                },
            ]) // library albums
            .mockResolvedValueOnce([]); // empty albums
        (prisma.ownedAlbum.findFirst as jest.Mock).mockResolvedValueOnce(null);
        (prisma.discoveryAlbum.findFirst as jest.Mock).mockResolvedValueOnce(
            null,
        );
        (prisma.album.updateMany as jest.Mock).mockResolvedValueOnce({
            count: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 1,
            }),
        );
        expect(prisma.album.updateMany).toHaveBeenCalledWith({
            where: {
                id: { in: ["album-discovery-table-1"] },
                location: "LIBRARY",
            },
            data: { location: "DISCOVER" },
        });
    });

    it("skips mislocation changes when liked discovery albums exist for artist", async () => {
        const { module, prisma } = loadDataIntegrity();

        (prisma.downloadJob.findMany as jest.Mock).mockResolvedValueOnce([
            {
                discoveryBatchId: "batch-1",
                status: "completed",
                metadata: {
                    albumTitle: "Discovery Album",
                    artistName: "Discovery Artist",
                    artistMbid: "artist-mbid-liked",
                },
            },
        ]);
        (prisma.album.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
                {
                    id: "album-liked-1",
                    title: "Discovery Album",
                    rgMbid: "rg-liked-1",
                    location: "LIBRARY",
                    artistId: "artist-liked-1",
                    artist: {
                        name: "Discovery Artist",
                        mbid: "artist-mbid-liked",
                    },
                },
            ])
            .mockResolvedValueOnce([]);
        (prisma.ownedAlbum.findFirst as jest.Mock).mockResolvedValueOnce(null);
        (prisma.discoveryAlbum.findMany as jest.Mock)
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ artistMbid: "artist-mbid-liked" }]);
        (prisma.album.updateMany as jest.Mock).mockResolvedValueOnce({
            count: 1,
        });

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                mislocatedAlbums: 0,
            }),
        );
        expect(prisma.album.updateMany).not.toHaveBeenCalled();
    });

    it("does not consolidate temp artists when no real artist match exists", async () => {
        const { module, prisma } = loadDataIntegrity();
        (prisma.artist.findMany as jest.Mock)
            .mockReset()
            .mockResolvedValueOnce([
                {
                    id: "temp-artist-no-real",
                    name: "No Real Match",
                    normalizedName: "no real match",
                },
            ])
            .mockResolvedValueOnce([]);
        (prisma.artist.findFirst as jest.Mock).mockResolvedValueOnce(null);

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({
                consolidatedArtists: 0,
            }),
        );
        expect(prisma.album.updateMany).not.toHaveBeenCalledWith(
            expect.objectContaining({
                where: { artistId: "temp-artist-no-real" },
            }),
        );
    });

    it("completes when a bounded scan contains exactly the maximum rows", async () => {
        const { module, prisma, logger } = loadDataIntegrity();
        const fullPage = Array.from({ length: 250 }, (_, index) => ({
            id: `download-${index.toString().padStart(3, "0")}`,
            metadata: {},
        }));
        (prisma.downloadJob.findMany as jest.Mock).mockImplementation(
            async () =>
                prisma.downloadJob.findMany.mock.calls.length <= 1_000
                    ? fullPage
                    : [],
        );

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({ oldDownloadJobs: 3 }),
        );
        expect(prisma.downloadJob.findMany).toHaveBeenCalledTimes(1_001);
        expect(logger.warn).not.toHaveBeenCalledWith(
            expect.stringContaining("truncated at 250000 rows"),
        );
    });

    it("truncates and warns only when rows exist beyond the scan bound", async () => {
        const { module, prisma, logger } = loadDataIntegrity();
        const fullPage = Array.from({ length: 250 }, (_, index) => ({
            id: `download-${index.toString().padStart(3, "0")}`,
            metadata: {},
        }));
        (prisma.downloadJob.findMany as jest.Mock).mockImplementation(
            async () =>
                prisma.downloadJob.findMany.mock.calls.length <= 1_000
                    ? fullPage
                    : [{ id: "download-over-bound", metadata: {} }],
        );

        await expect(module.runDataIntegrityCheck()).resolves.toEqual(
            expect.objectContaining({ oldDownloadJobs: 3 }),
        );
        expect(logger.warn).toHaveBeenCalledWith(
            "runDataIntegrityCheck.downloadJob.findMany.discoveryBatch truncated at 250000 rows",
        );
    });
});
