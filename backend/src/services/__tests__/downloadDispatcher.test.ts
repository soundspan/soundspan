const mockLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

jest.mock("../../utils/logger", () => ({
    logger: {
        child: jest.fn(() => mockLog),
    },
}));

const mockFindUnique = jest.fn();
const mockUpdate = jest.fn();
jest.mock("../../utils/db", () => ({
    prisma: {
        downloadJob: {
            findUnique: (...args: unknown[]) => mockFindUnique(...args),
            updateMany: (...args: unknown[]) => mockUpdate(...args),
        },
    },
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: unknown[]) => mockGetSystemSettings(...args),
}));

const mockLidarrAvailable = jest.fn();
jest.mock("../lidarr", () => ({
    lidarrService: {
        isEnabled: (...args: unknown[]) => mockLidarrAvailable(...args),
    },
}));

const mockSoulseekAvailable = jest.fn();
jest.mock("../soulseek", () => ({
    soulseekService: {
        isAvailable: (...args: unknown[]) => mockSoulseekAvailable(...args),
    },
}));

const mockTidalAvailable = jest.fn();
jest.mock("../tidal", () => ({
    tidalService: {
        isAvailable: (...args: unknown[]) => mockTidalAvailable(...args),
    },
}));

const mockYoutubeAvailable = jest.fn();
jest.mock("../youtubeDownload", () => ({
    youtubeDownloadService: {
        isAvailable: (...args: unknown[]) => mockYoutubeAvailable(...args),
    },
}));

const mockProcessTidalDownload = jest.fn();
jest.mock("../tidalLibraryDownload", () => ({
    processTidalDownload: (...args: unknown[]) =>
        mockProcessTidalDownload(...args),
}));

const mockProcessYoutubeDownload = jest.fn();
jest.mock("../youtubeLibraryDownload", () => ({
    processYoutubeDownload: (...args: unknown[]) =>
        mockProcessYoutubeDownload(...args),
}));

const mockProcessSoulseekDownload = jest.fn();
jest.mock("../soulseekLibraryDownload", () => ({
    processSoulseekDownload: (...args: unknown[]) =>
        mockProcessSoulseekDownload(...args),
}));

const mockStartDownload = jest.fn();
jest.mock("../simpleDownloadManager", () => ({
    simpleDownloadManager: {
        startDownload: (...args: unknown[]) => mockStartDownload(...args),
    },
}));

import {
    dispatchAlbumDownload,
    dispatchResolvedAlbumDownload,
    resolveAlbumDownloadRouting,
} from "../downloadDispatcher";

const baseParams = {
    jobId: "job-1",
    type: "album",
    mbid: "rg-1",
    subject: "Artist - Album",
    artistName: "Artist",
    albumTitle: "Album",
};

describe("dispatchAlbumDownload", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockFindUnique.mockResolvedValue({
            id: "job-1",
            userId: "user-1",
            metadata: { preserved: true },
        });
        mockUpdate.mockResolvedValue({ count: 1 });
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "soulseek",
            primaryFailureFallback: "none",
        });
        mockTidalAvailable.mockResolvedValue(false);
        mockLidarrAvailable.mockResolvedValue(true);
        mockSoulseekAvailable.mockResolvedValue(true);
        mockYoutubeAvailable.mockResolvedValue(false);
        mockProcessTidalDownload.mockResolvedValue(undefined);
        mockProcessYoutubeDownload.mockResolvedValue(undefined);
        mockProcessSoulseekDownload.mockResolvedValue(undefined);
        mockStartDownload.mockResolvedValue({ success: true });
    });

    it.each([
        { youtubeAlbumJobId: "729aa82df65d45e9b163bcbae7b81a31" },
        { youtubeAlbumBrowseId: "MPRE123" },
        { youtubeAlbumJobId: "malformed" },
    ])(
        "routes a started YouTube attempt back to its processor without probing %j",
        async (identity) => {
            mockFindUnique.mockResolvedValueOnce({
                id: "job-1",
                userId: "user-1",
                status: "processing",
                metadata: {
                    currentSource: "youtube",
                    albumSubmittedAt: new Date(0).toISOString(),
                    ...identity,
                },
            });

            await dispatchAlbumDownload(baseParams);

            expect(mockGetSystemSettings).not.toHaveBeenCalled();
            expect(mockYoutubeAvailable).not.toHaveBeenCalled();
            expect(mockProcessSoulseekDownload).not.toHaveBeenCalled();
            expect(mockProcessYoutubeDownload).toHaveBeenCalledWith(
                "job-1",
                "Artist",
                "Album",
                "user-1",
            );
        },
    );

    it("keeps TIDAL pinned during the submission grace period", async () => {
        mockFindUnique.mockResolvedValueOnce({
            id: "job-1",
            userId: "user-1",
            status: "processing",
            metadata: {
                currentSource: "tidal",
                tidalAlbumId: 123,
                albumSubmittedAt: new Date().toISOString(),
            },
        });
        await dispatchAlbumDownload(baseParams);
        expect(mockGetSystemSettings).not.toHaveBeenCalled();
        expect(mockProcessTidalDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockProcessSoulseekDownload).not.toHaveBeenCalled();
    });

    const expired = {
        id: baseParams.jobId,
        userId: "user-1",
        targetMbid: baseParams.mbid,
        status: "processing",
        startedAt: new Date(0),
        metadata: {
            queuedVia: "album-download-queue",
            currentSource: "tidal",
            tidalAlbumId: 123,
            albumSubmittedAt: new Date(0).toISOString(),
        },
    };

    it.each([
        ["soulseek", mockProcessSoulseekDownload],
        ["lidarr", mockStartDownload],
    ] as const)(
        "resets expired TIDAL before starting %s",
        async (downloadSource, processor) => {
            mockFindUnique.mockResolvedValueOnce(expired);
            mockGetSystemSettings.mockResolvedValue({ downloadSource });
            const routing = await resolveAlbumDownloadRouting(baseParams);
            expect(mockUpdate).not.toHaveBeenCalled();
            await dispatchResolvedAlbumDownload(routing, baseParams);

            expect(mockUpdate).toHaveBeenCalledTimes(1);
            const { where, data } = mockUpdate.mock.calls[0][0];
            expect(where).toMatchObject({
                id: expired.id,
                userId: expired.userId,
                type: "album",
                targetMbid: expired.targetMbid,
                status: { in: ["processing"] },
                metadata: { equals: expired.metadata },
            });
            expect(data.status).toBe("pending");
            expect(data).not.toHaveProperty("startedAt");
            expect(data.metadata.queuedVia).toBe(expired.metadata.queuedVia);
            expect(data.metadata).not.toHaveProperty("tidalAlbumId");
            expect(data.metadata).not.toHaveProperty("albumSubmittedAt");
            expect(processor).toHaveBeenCalledTimes(1);
            expect(mockUpdate.mock.invocationCallOrder[0]).toBeLessThan(
                processor.mock.invocationCallOrder[0],
            );
        },
    );

    it("stops dispatch when the expired TIDAL snapshot changed", async () => {
        mockFindUnique.mockResolvedValueOnce(expired);
        mockUpdate.mockResolvedValueOnce({ count: 0 });
        await dispatchAlbumDownload(baseParams);
        expect(mockUpdate).toHaveBeenCalledTimes(1);
        expect(mockProcessSoulseekDownload).not.toHaveBeenCalled();
        expect(mockStartDownload).not.toHaveBeenCalled();
        expect(mockProcessTidalDownload).not.toHaveBeenCalled();
        expect(mockProcessYoutubeDownload).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        "routes expired TIDAL submissions using current availability (enabled %s)",
        async (enabled) => {
            mockFindUnique.mockResolvedValueOnce(expired);
            mockGetSystemSettings.mockResolvedValue({
                downloadSource: "tidal",
                primaryFailureFallback: "soulseek",
            });
            mockTidalAvailable.mockResolvedValue(enabled);
            await dispatchAlbumDownload(baseParams);
            expect(mockGetSystemSettings).toHaveBeenCalledTimes(1);
            if (enabled) expect(mockUpdate).not.toHaveBeenCalled();
            expect(mockProcessTidalDownload).toHaveBeenCalledTimes(
                enabled ? 1 : 0,
            );
            expect(mockProcessSoulseekDownload).toHaveBeenCalledTimes(
                enabled ? 0 : 1,
            );
        },
    );

    it("dispatches an available configured YouTube source", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "youtube",
            primaryFailureFallback: "none",
        });
        mockYoutubeAvailable.mockResolvedValue(true);

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessYoutubeDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("dispatches an available configured TIDAL source", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "none",
        });
        mockTidalAvailable.mockResolvedValue(true);

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessTidalDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockTidalAvailable).toHaveBeenCalledTimes(1);
        expect(mockLidarrAvailable).toHaveBeenCalledTimes(1);
        expect(mockSoulseekAvailable).toHaveBeenCalledTimes(1);
        expect(mockYoutubeAvailable).toHaveBeenCalledTimes(1);
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("dispatches a resolved routing snapshot without probing sources twice", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "none",
        });
        mockTidalAvailable.mockResolvedValue(true);
        const routing = await resolveAlbumDownloadRouting(baseParams);

        await dispatchResolvedAlbumDownload(routing, baseParams);

        expect(mockGetSystemSettings).toHaveBeenCalledTimes(1);
        expect(mockTidalAvailable).toHaveBeenCalledTimes(1);
        expect(mockLidarrAvailable).toHaveBeenCalledTimes(1);
        expect(mockSoulseekAvailable).toHaveBeenCalledTimes(1);
        expect(mockYoutubeAvailable).toHaveBeenCalledTimes(1);
        expect(mockProcessTidalDownload).toHaveBeenCalledTimes(1);
    });

    it("passes the resolved Soulseek runtime fallback snapshot to TIDAL", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "soulseek",
        });
        mockTidalAvailable.mockResolvedValue(true);
        const routing = await resolveAlbumDownloadRouting(baseParams);
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "lidarr",
        });

        await dispatchResolvedAlbumDownload(routing, baseParams);

        expect(mockGetSystemSettings).toHaveBeenCalledTimes(1);
        expect(mockProcessTidalDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
            { fallbackSource: "soulseek" },
        );
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("uses YouTube as an available explicit fallback", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "youtube",
        });
        mockYoutubeAvailable.mockResolvedValue(true);

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessYoutubeDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
    });

    it("falls back from unavailable YouTube to Soulseek", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "youtube",
            primaryFailureFallback: "soulseek",
        });

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessSoulseekDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockProcessYoutubeDownload).not.toHaveBeenCalled();
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("dispatches an available configured Soulseek source", async () => {
        await dispatchAlbumDownload({
            ...baseParams,
            artistName: undefined,
            albumTitle: undefined,
            subject: "Split Artist - Split - Album",
        });

        expect(mockProcessSoulseekDownload).toHaveBeenCalledWith(
            "job-1",
            "Split Artist",
            "Split - Album",
            "user-1",
        );
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("keeps an all-unavailable legacy resolution on Soulseek", async () => {
        mockGetSystemSettings.mockResolvedValue({ downloadSource: "soulseek" });
        mockLidarrAvailable.mockResolvedValue(false);
        mockSoulseekAvailable.mockResolvedValue(false);

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessSoulseekDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockStartDownload).not.toHaveBeenCalled();
    });

    it("passes a supplied artist MBID to the Lidarr manager", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "lidarr",
            primaryFailureFallback: "none",
        });

        await dispatchAlbumDownload({
            ...baseParams,
            artistMbid: "artist-mbid-1",
        });

        expect(mockStartDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "rg-1",
            "user-1",
            false,
            "artist-mbid-1",
        );
    });

    it("uses the subject for both names when no delimiter or metadata exists", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "lidarr",
            primaryFailureFallback: "none",
        });

        await dispatchAlbumDownload({
            ...baseParams,
            artistName: undefined,
            albumTitle: undefined,
            subject: "SingleSubject",
        });

        expect(mockStartDownload).toHaveBeenCalledWith(
            "job-1",
            "SingleSubject",
            "SingleSubject",
            "rg-1",
            "user-1",
        );
    });

    it("logs unsuccessful manager starts without throwing", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "lidarr",
            primaryFailureFallback: "none",
        });

        mockStartDownload.mockResolvedValueOnce({
            success: false,
            error: "unavailable indexer",
        });

        await dispatchAlbumDownload(baseParams);

        expect(mockLog.error).toHaveBeenCalledWith(
            "Lidarr download start failed",
            { jobId: "job-1" },
        );
    });

    it("fails without dispatch when the unavailable primary uses Skip", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "none",
        });

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessTidalDownload).not.toHaveBeenCalled();
        expect(mockStartDownload).not.toHaveBeenCalled();
        expect(mockUpdate).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "job-1",
                metadata: { equals: { preserved: true } },
                status: { in: ["pending", "processing"] },
            }),
            data: {
                status: "failed",
                error: 'tidal is unavailable and "When primary source fails" is set to Skip',
                completedAt: expect.any(Date),
                metadata: {
                    preserved: true,
                    currentSource: "tidal",
                    statusText: "tidal unavailable — skipped",
                    failedAt: expect.any(String),
                },
            },
        });
    });

    it("uses the explicitly configured manager fallback", async () => {
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "lidarr",
        });

        await dispatchAlbumDownload(baseParams);

        expect(mockStartDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "rg-1",
            "user-1",
        );
    });

    it("fails when both the primary and configured fallback are unavailable", async () => {
        mockFindUnique.mockResolvedValueOnce({
            id: "job-1",
            userId: "user-1",
            metadata: "scalar metadata",
        });
        mockGetSystemSettings.mockResolvedValue({
            downloadSource: "tidal",
            primaryFailureFallback: "lidarr",
        });
        mockLidarrAvailable.mockResolvedValue(false);

        await dispatchAlbumDownload(baseParams);

        expect(mockStartDownload).not.toHaveBeenCalled();
        expect(mockUpdate).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "job-1",
                metadata: { equals: "scalar metadata" },
                status: { in: ["pending", "processing"] },
            }),
            data: {
                status: "failed",
                error: "tidal is unavailable and the configured fallback (lidarr) is also unavailable",
                completedAt: expect.any(Date),
                metadata: {
                    currentSource: "tidal",
                    statusText: "tidal and fallback lidarr unavailable",
                    failedAt: expect.any(String),
                },
            },
        });
    });

    it("preserves the legacy availability ladder when fallback is absent", async () => {
        mockGetSystemSettings.mockResolvedValue({ downloadSource: "tidal" });

        await dispatchAlbumDownload(baseParams);

        expect(mockProcessSoulseekDownload).toHaveBeenCalledWith(
            "job-1",
            "Artist",
            "Album",
            "user-1",
        );
        expect(mockStartDownload).not.toHaveBeenCalled();
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("returns without probing sources when the job no longer exists", async () => {
        mockFindUnique.mockResolvedValueOnce(null);

        await dispatchAlbumDownload(baseParams);

        expect(mockGetSystemSettings).not.toHaveBeenCalled();
        expect(mockLog.error).toHaveBeenCalledWith("Job job-1 not found");
    });

    it("leaves non-album jobs undispatched", async () => {
        await dispatchAlbumDownload({ ...baseParams, type: "artist" });

        expect(mockGetSystemSettings).not.toHaveBeenCalled();
        expect(mockStartDownload).not.toHaveBeenCalled();
    });
});
