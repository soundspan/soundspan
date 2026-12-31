const mockLoggerDebug = jest.fn();
const mockLogger = {
    debug: mockLoggerDebug,
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

jest.mock("../../utils/logger", () => ({
    logger: mockLogger,
}));

jest.mock("../../config", () => ({ config: { catalogPersistence: { enabled: true } } }));
jest.mock("../musicScannerIdentity", () => ({
    resolveScannerArtist: async () => ({ artist: { id: "artist" } }),
}));
jest.mock("../../metrics", () => ({ recordCatalogWrite: jest.fn() }));

jest.mock("../../utils/db", () => ({
    prisma: {
        album: { upsert: jest.fn() },
        track: { upsert: jest.fn() },
        downloadJob: {
            findUnique: jest.fn(),
            updateMany: jest.fn(),
        },
    },
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../youtubeDownload", () => ({
    youtubeDownloadService: {
        searchAlbums: jest.fn(),
        startAlbumDownload: jest.fn(),
        getAlbumDownloadJobStatus: jest.fn(),
    },
    watchYouTubeDownloadJobUntilTerminal: jest.fn(),
}));

jest.mock("../simpleDownloadManager", () => ({
    simpleDownloadManager: { startDownload: jest.fn() },
}));

jest.mock("../tidalLibraryDownload", () => ({
    processTidalDownload: jest.fn(),
}));

jest.mock("../coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));

const mockGetExpectedTrackCount = jest.fn();
const mockGetReleaseGroup = jest.fn();
jest.mock("../musicbrainz", () => ({
    musicBrainzService: {
        getExpectedTrackCount: (...args: unknown[]) =>
            mockGetExpectedTrackCount(...args),
        getReleaseGroup: (...args: unknown[]) => mockGetReleaseGroup(...args),
    },
}));

import { prisma } from "../../utils/db";
import { getSystemSettings } from "../../utils/systemSettings";
import { simpleDownloadManager } from "../simpleDownloadManager";
import {
    watchYouTubeDownloadJobUntilTerminal,
    youtubeDownloadService,
} from "../youtubeDownload";
import { processTidalDownload } from "../tidalLibraryDownload";
import {
    findAlbumBrowseId,
    processYoutubeDownload,
} from "../youtubeLibraryDownload";
import { requestCoalescedLibraryScan } from "../coalescedLibraryScan";

const mockFindUnique = prisma.downloadJob.findUnique as jest.Mock;
const mockUpdate = prisma.downloadJob.updateMany as jest.Mock;
const mockSettings = getSystemSettings as jest.Mock;
const mockSearch = youtubeDownloadService.searchAlbums as jest.Mock;
const mockStartAlbum = youtubeDownloadService.startAlbumDownload as jest.Mock;
const mockGetAlbumStatus =
    youtubeDownloadService.getAlbumDownloadJobStatus as jest.Mock;
const mockWatch = watchYouTubeDownloadJobUntilTerminal as jest.Mock;
const mockFallback = simpleDownloadManager.startDownload as jest.Mock;
const mockProcessTidalDownload = processTidalDownload as jest.Mock;
const mockScan = requestCoalescedLibraryScan as jest.Mock;

const completedStatus = {
    jobId: "729aa82df65d45e9b163bcbae7b81a31",
    browseId: "MPRE123",
    status: "completed",
    progressPct: 100,
    albumTitle: "Album",
    albumArtist: "Artist",
    totalTracks: 10,
    downloaded: 9,
    failed: 1,
    errors: [],
    error: null,
    createdAt: 1,
};

describe("youtubeLibraryDownload", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockFindUnique.mockResolvedValue({
            targetMbid: "rg-1",
            metadata: { retained: true },
        });
        mockUpdate.mockResolvedValue({ count: 1 });
        mockSettings.mockResolvedValue({ primaryFailureFallback: "none" });
        mockSearch.mockResolvedValue([
            { browseId: "MPRE123", title: "Album", artists: ["Artist"] },
        ]);
        mockStartAlbum.mockResolvedValue({
            jobId: "729aa82df65d45e9b163bcbae7b81a31",
            status: "queued",
        });
        mockWatch.mockImplementation(async (id, get) => {
            const result = await get(id);
            return result.status === "completed" ? "completed" : "failed";
        });
        mockGetAlbumStatus.mockResolvedValue(completedStatus);
        mockFallback.mockResolvedValue({ success: true });
        mockScan.mockResolvedValue(undefined);
        mockGetExpectedTrackCount.mockResolvedValue(9);
        mockGetReleaseGroup.mockResolvedValue(null);
    });

    it("retires an expired TIDAL submission before starting YouTube", async () => {
        mockFindUnique.mockResolvedValueOnce({
            targetMbid: "rg-1",
            metadata: {
                currentSource: "tidal",
                tidalAlbumId: 123,
                albumSubmittedAt: new Date(0).toISOString(),
            },
        });
        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");
        expect(mockStartAlbum).toHaveBeenCalledTimes(1);
        expect(mockUpdate.mock.invocationCallOrder[0]).toBeLessThan(
            mockSearch.mock.invocationCallOrder[0],
        );
        expect(mockUpdate.mock.calls[0][0].data.metadata).not.toHaveProperty(
            "albumSubmittedAt",
        );
        for (const [write] of mockUpdate.mock.calls)
            expect(write.data.metadata).not.toHaveProperty("tidalAlbumId");
    });

    it("reserves the album before submission and stores the receipt before polling", async () => {
        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        const order = mockUpdate.mock.invocationCallOrder;
        const metadata = mockUpdate.mock.calls.map(
            ([call]) => call.data.metadata,
        );
        const reserved = metadata.findIndex(
            (entry) =>
                entry.youtubeAlbumBrowseId === "MPRE123" &&
                !entry.youtubeAlbumJobId,
        );
        const linked = metadata.findIndex(
            (entry) =>
                entry.youtubeAlbumBrowseId === "MPRE123" &&
                entry.youtubeAlbumJobId === completedStatus.jobId,
        );
        expect(order[reserved]).toBeLessThan(
            mockStartAlbum.mock.invocationCallOrder[0],
        );
        expect(order[linked]).toBeGreaterThan(
            mockStartAlbum.mock.invocationCallOrder[0],
        );
        expect(order[linked]).toBeLessThan(
            mockGetAlbumStatus.mock.invocationCallOrder[0],
        );
        expect(mockGetAlbumStatus).toHaveBeenCalledTimes(1);
        expect(mockGetAlbumStatus).toHaveBeenCalledWith(
            completedStatus.jobId,
            "MPRE123",
        );
    });

    it.each(["MPRE123", undefined])(
        "resumes a receipt with browse ID %s without another search or POST",
        async (browseId) => {
            mockFindUnique.mockResolvedValue({
                targetMbid: "rg-1",
                metadata: {
                    currentSource: "youtube",
                    youtubeAlbumJobId: completedStatus.jobId,
                    youtubeAlbumBrowseId: browseId,
                    expectedTracks: 9,
                },
            });

            await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

            expect(mockSearch).not.toHaveBeenCalled();
            expect(mockStartAlbum).not.toHaveBeenCalled();
            expect(mockGetAlbumStatus).toHaveBeenCalledTimes(1);
            expect(mockGetAlbumStatus).toHaveBeenCalledWith(
                completedStatus.jobId,
                browseId,
            );
            expect(mockScan).toHaveBeenCalledTimes(1);
        },
    );

    it.each([
        { youtubeAlbumBrowseId: "MPRE123" },
        { youtubeAlbumJobId: "bad-path" },
        { youtubeAlbumJobId: completedStatus.jobId, youtubeAlbumBrowseId: " " },
        { youtubeAlbumJobId: null },
    ])("fails closed for an unconfirmed attempt %j", async (identity) => {
        mockFindUnique.mockResolvedValue({
            targetMbid: "rg-1",
            metadata: {
                currentSource: "youtube",
                ...identity,
                expectedTracks: 9,
            },
        });

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1", {
            fallbackSource: "lidarr",
        });

        expect(mockSearch).not.toHaveBeenCalled();
        expect(mockStartAlbum).not.toHaveBeenCalled();
        expect(mockGetAlbumStatus).not.toHaveBeenCalled();
        expect(mockFallback).not.toHaveBeenCalled();
        expect(mockScan).not.toHaveBeenCalled();
        expect(mockUpdate.mock.calls.at(-1)?.[0].data.status).toBe("failed");
    });

    it("keeps confirmed sidecar cancellation out of failure history and scan admission", async () => {
        mockGetAlbumStatus.mockResolvedValueOnce({
            ...completedStatus,
            status: "cancelled",
        });

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        expect(mockUpdate.mock.calls.at(-1)?.[0].data).toMatchObject({
            status: "cancelled",
            cleared: true,
            error: null,
        });
        expect(mockScan).not.toHaveBeenCalled();
    });

    it("uses the provider result count to fail an incomplete album", async () => {
        const targetMbid = "01234567-89ab-cdef-0123-456789abcdef";
        mockFindUnique.mockResolvedValue({ targetMbid, metadata: {} });
        (prisma.album.upsert as jest.Mock).mockResolvedValueOnce({ id: "album", tracks: [] });
        mockGetExpectedTrackCount.mockResolvedValueOnce(10);
        mockGetAlbumStatus.mockResolvedValueOnce({
            ...completedStatus,
            errors: [{ title: "Second song", trackNo: 2, videoId: "video", error: "private" }],
        });

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        expect(prisma.album.upsert).toHaveBeenCalledWith(expect.objectContaining({
            where: { rgMbid: targetMbid },
            create: expect.objectContaining({ rgMbid: targetMbid, location: "CATALOG" }),
        }));
        expect(prisma.track.upsert).toHaveBeenCalledWith(expect.objectContaining({
            create: expect.objectContaining({
                albumId: "album", title: "Second song", trackNo: 2, filePath: null,
            }),
        }));
        expect((prisma.track.upsert as jest.Mock).mock.invocationCallOrder[0])
            .toBeLessThan(mockScan.mock.invocationCallOrder[0]);
        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    status: "failed",
                    error: "Partial download: 9/10 tracks. Failed: Second song",
                    metadata: expect.objectContaining({
                        statusText: "Partial download: 9/10 tracks. Failed: Second song",
                        partial: true,
                        expectedTracks: 10,
                    }),
                }),
            }),
        );
    });

    it("tries the next symbol-title query and stops after a match", async () => {
        mockSearch.mockResolvedValueOnce([]).mockResolvedValueOnce([
            {
                browseId: "MINUS",
                title: "- (Deluxe)",
                artists: ["Ed Sheeran"],
            },
        ]);

        await expect(findAlbumBrowseId("Ed Sheeran", "−")).resolves.toBe(
            "MINUS",
        );
        expect(mockSearch.mock.calls.map(([query]) => query)).toEqual([
            "Ed Sheeran −",
            "Ed Sheeran -",
        ]);
    });

    it("prefers an exact normalized title and artist match", async () => {
        mockSearch.mockResolvedValueOnce([
            {
                browseId: "LOOSE",
                title: "Album Deluxe",
                artists: ["Artist"],
            },
            {
                browseId: "EXACT",
                title: "Al-bum",
                artists: ["Ar tist"],
            },
        ]);

        await expect(findAlbumBrowseId("Artist", "Album")).resolves.toBe(
            "EXACT",
        );
        expect(mockSearch).toHaveBeenCalledWith("Artist Album");
    });

    it("matches accent, punctuation, conjunction, and edition variants", async () => {
        mockSearch.mockResolvedValueOnce([
            {
                browseId: "WRONG-ARTIST",
                title: "Renaissance (Deluxe Edition)",
                artists: ["Different Artist"],
            },
            {
                browseId: "CANONICAL",
                title: "Renaissance (Deluxe Edition)",
                artists: ["Beyonce and Jay-Z"],
            },
        ]);

        await expect(
            findAlbumBrowseId(
                "Beyoncé & Jay Z",
                "Renaissance (Deluxe Edition)",
            ),
        ).resolves.toBe("CANONICAL");
    });

    it("returns null for a matching title when every artist is wrong", async () => {
        mockSearch.mockResolvedValueOnce([
            {
                browseId: "LOOSE",
                title: "Album Deluxe",
                artists: ["Artist"],
            },
            {
                browseId: "TITLE",
                title: "Al-bum",
                artists: ["DJ Khaled"],
            },
        ]);

        await expect(findAlbumBrowseId("Artist", "Album")).resolves.toBeNull();
        expect(mockLoggerDebug).toHaveBeenCalledWith(
            "No acceptable album match found",
            {
                artistName: "Artist",
                albumTitle: "Album",
                releaseKind: null,
                candidateCount: 2,
                queryCount: 1,
            },
        );
        expect(mockLoggerDebug).toHaveBeenCalledTimes(1);
    });

    it("returns null instead of falling back to the first browse id", async () => {
        mockSearch.mockResolvedValueOnce([
            { title: "No Identifier", artists: ["Artist"] },
            {
                browseId: "FIRST",
                title: "Loose Result",
                artists: ["Different Artist"],
            },
            {
                browseId: "SECOND",
                title: "Another Result",
                artists: ["Artist"],
            },
        ]);

        await expect(findAlbumBrowseId("Artist", "Album")).resolves.toBeNull();
    });

    it("matches an edition-suffixed candidate after stripping both titles", async () => {
        mockSearch.mockResolvedValueOnce([
            {
                browseId: "DELUXE",
                title: "Renaissance (Deluxe Edition)",
                artists: ["Beyoncé"],
            },
        ]);

        await expect(findAlbumBrowseId("Beyoncé", "Renaissance")).resolves.toBe(
            "DELUXE",
        );
    });

    it("rejects a sole candidate with the wrong artist", async () => {
        mockSearch.mockResolvedValueOnce([
            {
                browseId: "TROPHIES",
                title: "Trophies",
                artists: ["Young Money"],
            },
        ]);

        await expect(
            findAlbumBrowseId("Drake", "Trophies"),
        ).resolves.toBeNull();
    });

    it("accepts a candidate when any listed artist matches", async () => {
        mockSearch.mockResolvedValueOnce([
            {
                browseId: "COLLAB",
                title: "Her Loss",
                artists: ["21 Savage", "Drake"],
            },
        ]);

        await expect(findAlbumBrowseId("Drake", "Her Loss")).resolves.toBe(
            "COLLAB",
        );
    });

    it.each([
        {
            description: "an empty artist list",
            candidate: {
                browseId: "EMPTY-ARTISTS",
                title: "Album",
                artists: [],
            },
        },
        {
            description: "an omitted artist list",
            candidate: {
                browseId: "MISSING-ARTISTS",
                title: "Album",
            },
        },
    ])(
        "returns null without starting a download for $description",
        async ({ candidate }) => {
            mockSearch.mockResolvedValueOnce([candidate]);

            await expect(
                findAlbumBrowseId("Artist", "Album"),
            ).resolves.toBeNull();
            expect(mockStartAlbum).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["Single", ["album", "ep", "single"], "MPRE3"],
        ["Single", ["album", "ep"], "MPRE2"],
        ["Single", ["album"], null],
        ["EP", ["single", "album", "ep"], "MPRE3"],
        ["EP", ["single"], "MPRE1"],
        ["Album", ["single", "ep", "album"], "MPRE3"],
        ["Album", ["single"], null],
        ["Single", [null], "MPRE1"],
        ["Broadcast", ["album", "single"], "MPRE1"],
        [undefined, ["album", "single"], "MPRE1"],
    ] as const)(
        "for a MusicBrainz %s downloads from the kinds %j the album %s",
        async (primaryType, kinds, browseId) => {
            mockGetReleaseGroup.mockResolvedValue({
                "primary-type": primaryType,
            });
            mockSearch.mockResolvedValue(
                kinds.map((releaseKind, index) => ({
                    browseId: `MPRE${index + 1}`,
                    title: "Royals",
                    artists: ["Lorde"],
                    releaseKind,
                })),
            );

            await processYoutubeDownload("job-1", "Lorde", "Royals", "user-1");

            expect(mockStartAlbum.mock.calls).toEqual(
                browseId === null ? [] : [[browseId, undefined, undefined, "rg-1"]],
            );
        },
    );

    it("returns null when no result carries a browse id", async () => {
        mockSearch.mockResolvedValueOnce([
            { title: "Album", artists: ["Artist"] },
            { browseId: "", title: "Album", artists: ["Artist"] },
        ]);

        await expect(findAlbumBrowseId("Artist", "Album")).resolves.toBeNull();
    });

    it("completes the job and queues a youtube-download library scan", async () => {
        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        expect(mockStartAlbum).toHaveBeenCalledWith("MPRE123", undefined, undefined, "rg-1");
        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-1",
                    userId: "user-1",
                    type: "album",
                    status: { in: ["pending", "processing"] },
                }),
                data: expect.objectContaining({
                    status: "completed",
                    metadata: expect.objectContaining({
                        currentSource: "youtube",
                        statusText: "YouTube Music ✓ 9/10 tracks",
                        youtubeResult: {
                            downloaded: 9,
                            failed: 1,
                            totalTracks: 10,
                        },
                    }),
                }),
            }),
        );
        expect(mockScan).toHaveBeenCalledWith("user-1", "youtube-download");
        expect(
            mockUpdate.mock.calls.some(
                ([call]) =>
                    call.data?.metadata?.statusText ===
                        "Searching YouTube Music..." &&
                    call.data?.error === null,
            ),
        ).toBe(true);
    });

    it("persists progress only when the reported percentage changes", async () => {
        mockWatch.mockImplementationOnce(async (id, get, options) => {
            await options.onStatus({ progressPct: 10 });
            await options.onStatus({ progressPct: 10 });
            await options.onStatus({ progressPct: 55 });
            await get(id);
            return "completed";
        });

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        const statusTexts = mockUpdate.mock.calls.map(
            ([request]) => request.data.metadata?.statusText,
        );
        expect(
            statusTexts.filter((text) => text === "YouTube Music 10%"),
        ).toHaveLength(1);
        expect(
            statusTexts.filter((text) => text === "YouTube Music 55%"),
        ).toHaveLength(1);
    });

    it("omits the manager response from a failed fallback log", async () => {
        mockSearch.mockResolvedValueOnce([]);
        mockFallback.mockResolvedValueOnce({
            success: false,
            error: "private manager response",
        });
        await processYoutubeDownload("job-1", "Artist", "Album", "user-1", {
            fallbackSource: "lidarr",
        });
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Lidarr fallback failed",
            { jobId: "job-1", source: "youtube" },
        );
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(
            "private manager response",
        );
    });

    it("hands a search miss to a configured lidarr fallback", async () => {
        mockSearch.mockResolvedValueOnce([]);
        const before = Date.now();
        await processYoutubeDownload("job-1", "Artist", "Album", "user-1", {
            fallbackSource: "lidarr",
        });

        const lastWrite = mockUpdate.mock.calls.at(-1)?.[0];
        expect(lastWrite.data.metadata.currentSource).toBe("lidarr");
        expect(
            Date.parse(lastWrite.data.metadata.startedAt),
        ).toBeGreaterThanOrEqual(before);
        expect(mockUpdate.mock.invocationCallOrder.at(-1)).toBeLessThan(
            mockFallback.mock.invocationCallOrder[0],
        );
        expect(mockFallback).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "rg-1",
            "user-1",
            false,
            undefined,
        );
        expect(mockStartAlbum).not.toHaveBeenCalled();
    });

    it("hands a search miss to a configured tidal fallback", async () => {
        mockSearch.mockResolvedValueOnce([]);
        await processYoutubeDownload("job-1", "Artist", "Album", "user-1", {
            fallbackSource: "tidal",
        });

        expect(mockProcessTidalDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
            { isFallback: true },
        );
        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-1",
                    userId: "user-1",
                    type: "album",
                    status: { in: ["pending", "processing"] },
                }),
                data: expect.objectContaining({
                    metadata: expect.objectContaining({
                        currentSource: "tidal",
                        statusText: "YouTube Music not found → tidal",
                    }),
                }),
            }),
        );
    });

    it("does not bounce a tidal fallback back to tidal on another search miss", async () => {
        mockSearch.mockResolvedValueOnce([]);
        mockSettings.mockResolvedValueOnce({
            primaryFailureFallback: "tidal",
        });

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1", {
            isFallback: true,
            fallbackSource: "tidal",
        });

        expect(mockProcessTidalDownload).not.toHaveBeenCalled();
        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-1",
                    userId: "user-1",
                    type: "album",
                    status: { in: ["pending", "processing"] },
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "YouTube download failed",
                }),
            }),
        );
    });

    it("persists only a sanitized error when album search misses", async () => {
        mockSearch.mockResolvedValueOnce([]);

        await processYoutubeDownload(
            "job-1",
            "Artist",
            "Secret Album",
            "user-1",
        );

        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    status: "failed",
                    error: "YouTube download failed",
                    metadata: expect.objectContaining({
                        statusText: "YouTube Music failed",
                    }),
                }),
            }),
        );
        expect(JSON.stringify(mockUpdate.mock.calls)).not.toContain(
            "Album not found on YouTube Music",
        );
    });

    it("fails a completed sidecar job that downloaded zero tracks", async () => {
        mockGetAlbumStatus.mockResolvedValueOnce({
            ...completedStatus,
            downloaded: 0,
            failed: 10,
        });

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    status: "failed",
                    error: "YouTube download failed",
                }),
            }),
        );
        expect(mockScan).not.toHaveBeenCalled();
    });

    it("fails when the watched sidecar job is gone", async () => {
        mockWatch.mockResolvedValueOnce("gone");

        await processYoutubeDownload("job-1", "Artist", "Album", "user-1");

        expect(mockGetAlbumStatus).not.toHaveBeenCalled();
        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    status: "failed",
                    error: "YouTube download failed",
                }),
            }),
        );
    });
});
