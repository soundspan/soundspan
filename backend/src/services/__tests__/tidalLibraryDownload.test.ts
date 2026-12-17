const mockLoggerWarn = jest.fn();

const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: mockLoggerWarn,
    error: jest.fn(),
    child: jest.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

jest.mock("../../utils/logger", () => ({ logger: mockLogger }));

jest.mock("../../utils/db", () => ({
    prisma: {
        downloadJob: {
            findUnique: jest.fn(),
            updateMany: jest.fn(),
        },
    },
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../tidal", () => ({
    tidalService: {
        findAlbum: jest.fn(),
        downloadAlbum: jest.fn(),
    },
}));

jest.mock("../simpleDownloadManager", () => ({
    simpleDownloadManager: { startDownload: jest.fn() },
}));

jest.mock("../youtubeLibraryDownload", () => ({
    processYoutubeDownload: jest.fn(),
}));

jest.mock("../soulseekLibraryDownload", () => ({
    processSoulseekDownload: jest.fn(),
}));

jest.mock("../coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));

const mockGetExpectedTrackCount = jest.fn();
jest.mock("../musicbrainz", () => ({
    musicBrainzService: {
        getExpectedTrackCount: (...args: unknown[]) =>
            mockGetExpectedTrackCount(...args),
    },
}));

import { prisma } from "../../utils/db";
import { getSystemSettings } from "../../utils/systemSettings";
import { simpleDownloadManager } from "../simpleDownloadManager";
import { tidalService } from "../tidal";
import { processYoutubeDownload } from "../youtubeLibraryDownload";
import { processSoulseekDownload } from "../soulseekLibraryDownload";
import { processTidalDownload } from "../tidalLibraryDownload";
import { requestCoalescedLibraryScan } from "../coalescedLibraryScan";

const mockFindUnique = prisma.downloadJob.findUnique as jest.Mock;
const mockUpdate = prisma.downloadJob.updateMany as jest.Mock;
const mockSettings = getSystemSettings as jest.Mock;
const mockFindAlbum = tidalService.findAlbum as jest.Mock;
const mockDownloadAlbum = tidalService.downloadAlbum as jest.Mock;
const mockFallback = simpleDownloadManager.startDownload as jest.Mock;
const mockProcessYoutubeDownload = processYoutubeDownload as jest.Mock;
const mockProcessSoulseekDownload = processSoulseekDownload as jest.Mock;
const mockScan = requestCoalescedLibraryScan as jest.Mock;

describe("tidalLibraryDownload", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockFindUnique.mockResolvedValue({
            targetMbid: "rg-1",
            metadata: { retained: true },
        });
        mockUpdate.mockResolvedValue({ count: 1 });
        mockSettings.mockResolvedValue({ primaryFailureFallback: "none" });
        mockFindAlbum.mockResolvedValue({
            albumId: 123,
            title: "Album",
            artist: "Artist",
            numberOfTracks: 10,
        });
        mockDownloadAlbum.mockResolvedValue({
            album_id: 123,
            album_title: "Album",
            artist: "Artist",
            total_tracks: 10,
            downloaded: 9,
            failed: 1,
            tracks: [],
            errors: [],
        });
        mockFallback.mockResolvedValue({ success: true });
        mockProcessYoutubeDownload.mockResolvedValue(undefined);
        mockScan.mockResolvedValue(undefined);
        mockGetExpectedTrackCount.mockResolvedValue(9);
    });

    it("stops before reaching TIDAL if the job ends during metadata preparation", async () => {
        mockFindUnique
            .mockResolvedValueOnce({
                targetMbid: "rg-1",
                metadata: { retained: true },
            })
            .mockResolvedValueOnce(null);
        (prisma.downloadJob.updateMany as jest.Mock).mockResolvedValueOnce({
            count: 0,
        });
        await processTidalDownload("job-1", "Artist", "Album", "user-1");
        expect(mockFindAlbum).not.toHaveBeenCalled();
        expect(mockDownloadAlbum).not.toHaveBeenCalled();
        expect(mockScan).not.toHaveBeenCalled();
    });

    function redeliver(minutes: number) {
        const albumSubmittedAt = new Date(
            Date.now() - minutes * 60_000,
        ).toISOString();
        mockFindUnique.mockResolvedValueOnce({
            targetMbid: "rg-1",
            metadata: {
                currentSource: "tidal",
                tidalAlbumId: 123,
                albumSubmittedAt,
                queuedVia: "album-download-queue",
            },
        });
        return albumSubmittedAt;
    }

    it("waits for an in-flight TIDAL submission during the grace period", async () => {
        redeliver(14);
        await processTidalDownload("job-1", "Artist", "Album", "user-1");
        expect(mockFindAlbum).not.toHaveBeenCalled();
        expect(mockDownloadAlbum).not.toHaveBeenCalled();
        expect(mockScan).not.toHaveBeenCalled();
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("replaces an expired TIDAL submission and completes on redelivery", async () => {
        const stale = redeliver(16);
        await processTidalDownload("job-1", "Artist", "Album", "user-1");
        expect(mockFindAlbum).toHaveBeenCalledTimes(1);
        expect(mockDownloadAlbum).toHaveBeenCalledWith(123);
        const writes = mockUpdate.mock.calls.map(([change]) => change.data);
        expect(writes[0].metadata).not.toHaveProperty("albumSubmittedAt");
        expect(writes[0].metadata).not.toHaveProperty("tidalAlbumId");
        expect(
            Date.parse(writes.at(-2).metadata.albumSubmittedAt),
        ).toBeGreaterThan(Date.parse(stale));
        expect(writes.at(-1)).toMatchObject({
            status: "completed",
            metadata: { tidalAlbumId: 123, queuedVia: "album-download-queue" },
        });
        expect(mockScan).toHaveBeenCalledTimes(1);
    });

    it("ends an expired submission after one failed replacement download", async () => {
        redeliver(16);
        mockDownloadAlbum.mockRejectedValueOnce(
            new Error("provider refused download"),
        );
        await processTidalDownload("job-1", "Artist", "Album", "user-1");
        expect(mockDownloadAlbum).toHaveBeenCalledTimes(1);
        expect(mockUpdate.mock.calls.at(-1)[0].data).toMatchObject({
            status: "failed",
            error: "TIDAL download failed",
        });
        expect(mockScan).not.toHaveBeenCalled();
    });

    it("stops if cancellation wins the expired marker save", async () => {
        redeliver(16);
        mockUpdate.mockResolvedValueOnce({ count: 0 });
        mockFindUnique.mockResolvedValueOnce(null);
        await processTidalDownload("job-1", "Artist", "Album", "user-1");
        expect(mockUpdate).toHaveBeenCalledTimes(1);
        expect(mockUpdate.mock.calls[0][0].data.metadata).not.toHaveProperty(
            "tidalAlbumId",
        );
        expect(mockFindAlbum).not.toHaveBeenCalled();
        expect(mockDownloadAlbum).not.toHaveBeenCalled();
        expect(mockScan).not.toHaveBeenCalled();
    });

    it("keeps album names out of worker diagnostics", async () => {
        mockFindAlbum.mockResolvedValueOnce({
            albumId: 123,
            title: "private title",
            artist: "private artist",
            numberOfTracks: 9,
        });
        await processTidalDownload("job-1", "Artist", "Album", "user-1");
        expect(mockLogger.debug).toHaveBeenCalledWith("TIDAL album matched", {
            albumId: 123,
            tracks: 9,
        });
        expect(JSON.stringify(mockLogger.debug.mock.calls)).not.toContain(
            "private",
        );
    });

    it("uses the provider result count to fail an incomplete album", async () => {
        mockGetExpectedTrackCount.mockResolvedValueOnce(10);

        await processTidalDownload("job-1", "Artist", "Album", "user-1");

        expect(mockUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    status: "failed",
                    error: "Partial download: 9/10 tracks",
                    metadata: expect.objectContaining({
                        statusText: "Partial download: 9/10 tracks",
                        partial: true,
                        expectedTracks: 10,
                    }),
                }),
            }),
        );
    });

    it("completes the job and queues a tidal-download library scan", async () => {
        await processTidalDownload("job-1", "Artist", "Album", "user-1");

        expect(mockDownloadAlbum).toHaveBeenCalledWith(123);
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
                        currentSource: "tidal",
                        statusText: "TIDAL ✓ 9/10 tracks (1 failed)",
                    }),
                }),
            }),
        );
        expect(mockScan).toHaveBeenCalledWith("user-1", "tidal-download");
    });

    it("clears the first-attempt failure state after a successful retry", async () => {
        mockFindUnique.mockResolvedValueOnce({
            targetMbid: "rg-1",
            metadata: {
                retained: true,
                failedAt: "2026-08-24T10:00:00.000Z",
            },
        });

        await processTidalDownload("job-1", "Artist", "Album", "user-1");

        const searchingUpdate = mockUpdate.mock.calls.find(
            ([call]) =>
                call.data?.metadata?.statusText === "Searching TIDAL...",
        )?.[0];
        const completedUpdate = mockUpdate.mock.calls.find(
            ([call]) => call.data?.status === "completed",
        )?.[0];
        expect(searchingUpdate.data.error).toBeNull();
        expect(completedUpdate.data.error).toBeNull();
        expect(completedUpdate.data.metadata).toEqual(
            expect.objectContaining({ retained: true }),
        );
        expect(completedUpdate.data.metadata).not.toHaveProperty("failedAt");
    });

    it("keeps a completed download completed when scan admission fails", async () => {
        const scanError = new Error("scan queue unavailable");
        mockScan.mockRejectedValueOnce(scanError);

        await processTidalDownload("job-1", "Artist", "Album", "user-1");

        expect(
            mockUpdate.mock.calls.some(
                ([call]) => call.data?.status === "failed",
            ),
        ).toBe(false);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
            "TIDAL library scan enqueue failed; download status remains unchanged",
            { jobId: "job-1", source: "tidal" },
        );
    });

    it("hands a search miss to a configured youtube fallback", async () => {
        mockFindAlbum.mockResolvedValueOnce(null);
        await processTidalDownload("job-1", "Artist", "Album", "user-1", {
            fallbackSource: "youtube",
        });

        expect(mockProcessYoutubeDownload).toHaveBeenCalledWith(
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
                        currentSource: "youtube",
                        statusText: "TIDAL not found → youtube",
                    }),
                }),
            }),
        );
        expect(mockDownloadAlbum).not.toHaveBeenCalled();
    });

    it("hands a search miss to Soulseek instead of the Lidarr manager", async () => {
        mockFindAlbum.mockResolvedValueOnce(null);
        mockProcessSoulseekDownload.mockResolvedValueOnce({
            success: true,
            source: "soulseek",
        });

        await processTidalDownload("job-1", "Artist", "Album", "user-1", {
            fallbackSource: "soulseek",
        });

        expect(mockProcessSoulseekDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockFallback).not.toHaveBeenCalled();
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
                        currentSource: "soulseek",
                        statusText: "TIDAL not found → soulseek",
                    }),
                }),
            }),
        );
    });

    it("persists a sanitized failure when a TIDAL download throws", async () => {
        const rawError =
            "ECONNREFUSED http://tidal-internal:9999 token=secret123";
        mockDownloadAlbum.mockRejectedValueOnce(new Error(rawError));

        await processTidalDownload("job-1", "Artist", "Album", "user-1");

        const failedUpdate = mockUpdate.mock.calls.find(
            ([call]) => call.data?.status === "failed",
        )?.[0];
        expect(failedUpdate).toEqual(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "job-1",
                    userId: "user-1",
                    type: "album",
                    status: { in: ["pending", "processing"] },
                }),
                data: expect.objectContaining({
                    error: "TIDAL download failed",
                }),
            }),
        );
        expect(JSON.stringify(failedUpdate)).not.toContain(rawError);
    });

    it("marks a search miss failed when no fallback is configured", async () => {
        mockFindAlbum.mockResolvedValueOnce(null);

        await processTidalDownload("job-1", "Artist", "Album", "user-1");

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
                    error: "TIDAL download failed",
                }),
            }),
        );
        expect(JSON.stringify(mockUpdate.mock.calls)).not.toContain(
            "Album not found on TIDAL",
        );
    });

    it("marks the job failed when TIDAL downloads zero tracks", async () => {
        mockDownloadAlbum.mockResolvedValueOnce({
            album_id: 123,
            album_title: "Album",
            artist: "Artist",
            total_tracks: 10,
            downloaded: 0,
            failed: 10,
            tracks: [],
            errors: [],
        });

        await processTidalDownload("job-1", "Artist", "Album", "user-1");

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
                    error: "TIDAL download failed",
                }),
            }),
        );
        expect(JSON.stringify(mockUpdate.mock.calls)).not.toContain(
            "All 10 tracks failed to download",
        );
    });

    it("does not hand a youtube fallback back to youtube on another search miss", async () => {
        mockFindAlbum.mockResolvedValueOnce(null);
        mockSettings.mockResolvedValueOnce({
            primaryFailureFallback: "youtube",
        });

        await processTidalDownload("job-1", "Artist", "Album", "user-1", {
            isFallback: true,
            fallbackSource: "youtube",
        });

        expect(mockProcessYoutubeDownload).not.toHaveBeenCalled();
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
                    error: "TIDAL download failed",
                }),
            }),
        );
    });
});
