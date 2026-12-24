const mockAdd = jest.fn();
const mockGetJob = jest.fn();
const mockFindMany = jest.fn();
const mockFindUnique = jest.fn();
const mockUpdateMany = jest.fn();
jest.mock("../../../workers/queues", () => ({
    songDownloadQueue: { add: mockAdd, getJob: mockGetJob },
}));
jest.mock("../../../config", () => ({
    config: { music: { musicPath: "/music" } },
}));
jest.mock("../../../utils/db", () => ({
    prisma: {
        downloadJob: {
            findMany: mockFindMany,
            findUnique: mockFindUnique,
            updateMany: mockUpdateMany,
        },
    },
}));

import {
    enqueueSongDownload,
    enqueueSongDownloadInBackground,
    recoverSongDownloads,
} from "../songDownloadQueueService";

const row = {
    id: "song-1",
    type: "track",
    userId: "user-1",
    targetMbid: "tidal:42",
};

function bullJob(state: string) {
    return { getState: async () => state, remove: jest.fn(async () => {}) };
}

beforeEach(() => {
    jest.resetAllMocks();
    mockAdd.mockResolvedValue({});
    mockGetJob.mockResolvedValue(null);
    mockUpdateMany.mockResolvedValue({ count: 1 });
});

describe("song download admission", () => {
    it("enqueues a persisted job once under a stable Bull id", async () => {
        await enqueueSongDownload("song-1");
        expect(mockAdd).toHaveBeenCalledWith(
            "song-download",
            { jobId: "song-1" },
            { jobId: "songdl:song-1" },
        );
    });

    it("keeps the row pending for recovery when Bull refuses it", async () => {
        const refused = new Error("redis unavailable");
        mockAdd.mockRejectedValueOnce(refused);
        mockFindUnique.mockResolvedValueOnce({
            metadata: {
                queuedVia: "song-download-queue",
                currentSource: "tidal",
            },
            updatedAt: new Date(100),
        });

        await expect(enqueueSongDownload("song-1")).rejects.toBe(refused);
        expect(mockUpdateMany).toHaveBeenCalledWith({
            where: {
                id: "song-1",
                status: "pending",
                updatedAt: new Date(100),
            },
            data: {
                metadata: {
                    queuedVia: "song-download-queue",
                    currentSource: "tidal",
                    statusText: "Queue admission failed — retrying",
                },
            },
        });
    });

    it("contains a background enqueue failure", async () => {
        mockAdd.mockRejectedValueOnce(new Error("redis unavailable"));
        mockFindUnique.mockResolvedValueOnce(null);
        enqueueSongDownloadInBackground("song-1");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });
});

describe("song download recovery", () => {
    beforeEach(() => mockFindMany.mockResolvedValue([row]));

    it("looks at a bounded batch of song rows idle for five minutes", async () => {
        await recoverSongDownloads(new Date("2026-12-24T12:00:00.000Z"));
        expect(mockFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    type: "track",
                    status: { in: ["pending", "processing"] },
                    updatedAt: { lt: new Date("2026-12-24T11:55:00.000Z") },
                    metadata: {
                        path: ["queuedVia"],
                        equals: "song-download-queue",
                    },
                },
                take: 20,
            }),
        );
    });

    it("enqueues a row again when Bull has lost its job", async () => {
        await expect(recoverSongDownloads()).resolves.toBe(1);
        expect(mockGetJob).toHaveBeenCalledWith("songdl:song-1");
        expect(mockAdd).toHaveBeenCalledTimes(1);
    });

    it.each(["waiting", "active", "delayed", "paused"])(
        "leaves a %s job alone",
        async (state) => {
            const job = bullJob(state);
            mockGetJob.mockResolvedValueOnce(job);
            await expect(recoverSongDownloads()).resolves.toBe(0);
            expect(mockAdd).not.toHaveBeenCalled();
            expect(mockUpdateMany).not.toHaveBeenCalled();
            expect(job.remove).not.toHaveBeenCalled();
        },
    );

    it("fails the row of an exhausted job and drops the Bull record", async () => {
        const job = bullJob("failed");
        mockGetJob.mockResolvedValueOnce(job);
        mockFindUnique.mockResolvedValue({
            ...row,
            metadata: { queuedVia: "song-download-queue" },
        });
        await expect(recoverSongDownloads()).resolves.toBe(0);
        expect(mockUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    id: "song-1",
                    status: { in: ["pending", "processing"] },
                }),
                data: expect.objectContaining({
                    status: "failed",
                    error: "Download failed",
                }),
            }),
        );
        expect(job.remove).toHaveBeenCalledTimes(1);
        expect(mockAdd).not.toHaveBeenCalled();
    });

    it("replaces a completed Bull record that left the row active", async () => {
        const job = bullJob("completed");
        mockGetJob.mockResolvedValueOnce(job);
        await expect(recoverSongDownloads()).resolves.toBe(1);
        expect(job.remove.mock.invocationCallOrder[0]).toBeLessThan(
            mockAdd.mock.invocationCallOrder[0],
        );
    });
});
