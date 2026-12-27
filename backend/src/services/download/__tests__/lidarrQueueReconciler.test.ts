import { prisma } from "../../../utils/db";
import { lidarrService } from "../../lidarr";
import {
    reconcileWithLidarr,
    syncWithLidarrQueue,
} from "../lidarrQueueReconciler";
import { discoverWeeklyService } from "../../discoverWeekly";
import { requestCoalescedLibraryScan } from "../../coalescedLibraryScan";

jest.mock("../../../utils/db", () => ({
    prisma: {
        downloadJob: {
            findMany: jest.fn(),
            updateManyAndReturn: jest.fn(),
            updateMany: jest.fn(),
        },
    },
}));
jest.mock("../../../utils/logger", () => ({
    logger: { debug: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lidarr/lidarrHttpClient", () => ({
    lidarrErrorLogFields: (error: unknown) => ({
        message: error instanceof Error ? error.message : undefined,
    }),
}));
jest.mock("../../lidarr", () => ({
    lidarrService: { isAlbumAvailableInSnapshot: jest.fn() },
}));
jest.mock("../../discoverWeekly", () => ({
    discoverWeeklyService: { checkBatchCompletion: jest.fn() },
}));
jest.mock("../../coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));

describe("lidarrQueueReconciler", () => {
    const mockPrisma = prisma as any;
    const mockLidarr = lidarrService as any;

    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.downloadJob.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.downloadJob.updateManyAndReturn.mockResolvedValue([]);
    });

    it("reconciles available jobs by primary MBID and metadata Lidarr MBID", async () => {
        const snapshot = { queue: new Map() } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("primary", "download-1", "primary-mbid", {}),
            makeJob("fallback", "download-2", "missing", {
                lidarrMbid: "lidarr-mbid",
            }),
        ]);
        mockPrisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "primary" },
            { id: "fallback" },
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockImplementation(
            (_snapshot: unknown, mbid: string) =>
                mbid === "primary-mbid" || mbid === "lidarr-mbid",
        );

        await expect(reconcileWithLidarr(snapshot)).resolves.toEqual({
            reconciled: 2,
            errors: [],
            snapshot,
        });
        expect(mockPrisma.downloadJob.updateManyAndReturn).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    status: "processing",
                    id: { in: ["primary", "fallback"] },
                }),
            }),
        );
    });

    it("applies the three-check grace period before failing a missing queue item", async () => {
        const snapshot = { queue: new Map() } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("second-check", "missing-1", "album-1", {
                queueSyncMissingCount: 1,
            }),
            makeJob("third-check", "missing-2", "album-2", {
                queueSyncMissingCount: 2,
            }),
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(false);

        await expect(syncWithLidarrQueue(snapshot)).resolves.toEqual({
            cancelled: 1,
            errors: [],
        });
        expect(mockPrisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "second-check",
                    status: "processing",
                    lidarrRef: expect.any(String),
                    updatedAt: expect.any(Date),
                }),
                data: {
                    metadata: expect.objectContaining({
                        queueSyncMissingCount: 2,
                    }),
                },
            }),
        );
        expect(mockPrisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "third-check",
                    status: "processing",
                    lidarrRef: expect.any(String),
                    updatedAt: expect.any(Date),
                }),
                data: expect.objectContaining({
                    status: "failed",
                    lidarrRef: null,
                }),
            }),
        );
    });

    it("reconciles availability by parsed artist and album subject", async () => {
        const snapshot = { queue: new Map() } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            {
                ...makeJob("parsed", "download-1", null as never, {}),
                subject: "Parsed Artist - Parsed Album",
            },
        ]);
        mockPrisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "parsed" },
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockImplementation(
            (
                _snapshot: unknown,
                _mbid: string | undefined,
                artist: string | undefined,
                album: string | undefined,
            ) => artist === "Parsed Artist" && album === "Parsed Album",
        );

        await expect(reconcileWithLidarr(snapshot)).resolves.toEqual({
            reconciled: 1,
            errors: [],
            snapshot,
        });
    });

    it("checks discovery completion for every reconciled batch", async () => {
        const snapshot = { queue: new Map() } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            {
                ...makeJob("discovery", "download-1", "album-1", {}),
                discoveryBatchId: "batch-1",
            },
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(true);

        mockPrisma.downloadJob.updateManyAndReturn.mockResolvedValueOnce([
            { id: "discovery", discoveryBatchId: "batch-1" },
        ]);
        await reconcileWithLidarr(snapshot);

        expect(discoverWeeklyService.checkBatchCompletion).toHaveBeenCalledWith(
            "batch-1",
        );
        expect(requestCoalescedLibraryScan).not.toHaveBeenCalled();
    });

    it("requests one library scan for imports that sent no webhook", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("first", "download-1", "album-1", {}),
            makeJob("second", "download-2", "album-2", {}),
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(true);

        await reconcileWithLidarr({ queue: new Map() } as never);

        expect(requestCoalescedLibraryScan).toHaveBeenCalledTimes(1);
        expect(requestCoalescedLibraryScan).toHaveBeenCalledWith(
            null,
            "lidarr-reconciliation",
        );
    });

    it("requests no scan while Lidarr has no files", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("waiting", "download-1", "album-1", {}),
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(false);

        await reconcileWithLidarr({ queue: new Map() } as never);

        expect(requestCoalescedLibraryScan).not.toHaveBeenCalled();
    });

    it("keeps the job active for the next cycle when the scan request fails", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("imported", "download-1", "album-1", {}),
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(true);
        jest.mocked(requestCoalescedLibraryScan).mockRejectedValueOnce(
            new Error("redis down"),
        );

        await expect(
            reconcileWithLidarr({ queue: new Map() } as never),
        ).rejects.toThrow("redis down");
        expect(
            mockPrisma.downloadJob.updateManyAndReturn,
        ).not.toHaveBeenCalled();
    });

    it("resets the missing counter when the tracked download returns", async () => {
        const snapshot = {
            queue: new Map([["download-1", { downloadId: "download-1" }]]),
        } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("reset", "download-1", "album-1", {
                queueSyncMissingCount: 2,
            }),
        ]);

        await syncWithLidarrQueue(snapshot);

        expect(mockPrisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "reset",
                    status: "processing",
                    lidarrRef: expect.any(String),
                    updatedAt: expect.any(Date),
                }),
                data: {
                    metadata: expect.objectContaining({
                        queueSyncMissingCount: 0,
                        lastQueueSyncFound: expect.any(String),
                    }),
                },
            }),
        );
    });

    it("adopts a replacement queue download after three missing checks", async () => {
        const snapshot = {
            queue: new Map([
                [
                    "replacement-download",
                    {
                        downloadId: "replacement-download",
                        title: "Artist - Album WEB",
                    },
                ],
            ]),
        } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("replacement", "old-download", "album-1", {
                artistName: "Artist",
                albumTitle: "Album",
                queueSyncMissingCount: 2,
            }),
        ]);

        await syncWithLidarrQueue(snapshot);

        expect(mockPrisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "replacement",
                    status: "processing",
                    lidarrRef: expect.any(String),
                    updatedAt: expect.any(Date),
                }),
                data: expect.objectContaining({
                    lidarrRef: "replacement-download",
                    metadata: expect.objectContaining({
                        previousDownloadId: "old-download",
                        replacementDetected: true,
                    }),
                }),
            }),
        );
    });

    it("completes an available album after its queue item disappears", async () => {
        const snapshot = { queue: new Map() } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("available", "missing-download", "available-album", {
                artistName: "Artist",
                albumTitle: "Album",
                queueSyncMissingCount: 2,
            }),
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(true);

        await expect(syncWithLidarrQueue(snapshot)).resolves.toEqual({
            cancelled: 1,
            errors: [],
        });
        expect(mockPrisma.downloadJob.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "available",
                    status: "processing",
                    lidarrRef: expect.any(String),
                    updatedAt: expect.any(Date),
                }),
                data: expect.objectContaining({ status: "completed" }),
            }),
        );
        expect(requestCoalescedLibraryScan).toHaveBeenCalledTimes(1);
    });

    it("reports queue-sync write errors", async () => {
        const snapshot = { queue: new Map() } as never;
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("write-error", "missing-download", "album-1", {
                queueSyncMissingCount: 2,
            }),
        ]);
        mockLidarr.isAlbumAvailableInSnapshot.mockReturnValue(false);
        mockPrisma.downloadJob.updateMany.mockRejectedValue(
            new Error("write failed"),
        );

        await expect(syncWithLidarrQueue(snapshot)).resolves.toEqual({
            cancelled: 0,
            errors: ["write failed"],
        });
    });

    it("returns an empty reconciliation without requesting a snapshot", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([]);

        await expect(reconcileWithLidarr()).resolves.toEqual({
            reconciled: 0,
            errors: [],
        });
    });

    it("leaves reconciliation untouched when no snapshot is supplied", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("no-snapshot", "download-1", "album-1", {}),
        ]);

        await expect(reconcileWithLidarr()).resolves.toEqual({
            reconciled: 0,
            errors: [],
        });
        expect(
            mockPrisma.downloadJob.updateManyAndReturn,
        ).not.toHaveBeenCalled();
    });

    it("returns an empty queue sync without requesting a snapshot", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([]);

        await expect(syncWithLidarrQueue()).resolves.toEqual({
            cancelled: 0,
            errors: [],
        });
    });

    it("leaves queue sync untouched when no snapshot is supplied", async () => {
        mockPrisma.downloadJob.findMany.mockResolvedValue([
            makeJob("no-snapshot", "download-1", "album-1", {}),
        ]);

        await expect(syncWithLidarrQueue()).resolves.toEqual({
            cancelled: 0,
            errors: [],
        });
        expect(mockPrisma.downloadJob.updateMany).not.toHaveBeenCalled();
    });

    function makeJob(
        id: string,
        lidarrRef: string,
        targetMbid: string | null,
        metadata: Record<string, unknown>,
    ) {
        return {
            id,
            status: "processing",
            lidarrRef,
            targetMbid,
            discoveryBatchId: null,
            subject: "Artist - Album",
            metadata,
            createdAt: new Date(),
            updatedAt: new Date(),
        };
    }
});
