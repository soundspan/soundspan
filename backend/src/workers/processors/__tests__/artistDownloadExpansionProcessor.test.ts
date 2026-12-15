const mockDownloadJobFindUnique = jest.fn();
const mockDownloadJobUpdateMany = jest.fn();
const mockDownloadJobUpdate = jest.fn();
const mockAlbumFindFirst = jest.fn();
const mockTransaction = jest.fn();
const mockGetArtist = jest.fn();
const mockGetReleaseGroups = jest.fn();
const mockGetReleaseGroupsWithCredits = jest.fn();
const mockGetArtistCorrection = jest.fn();
const mockEnqueueAlbumDownloadInBackground = jest.fn();
const mockLogInfo = jest.fn();

jest.mock("../../../utils/db", () => ({
    prisma: {
        downloadJob: {
            updateMany: (...args: unknown[]) =>
                mockDownloadJobUpdateMany(...args),
            findUnique: (...args: unknown[]) =>
                mockDownloadJobFindUnique(...args),
            update: (...args: unknown[]) => mockDownloadJobUpdate(...args),
        },
        album: {
            findFirst: (...args: unknown[]) => mockAlbumFindFirst(...args),
        },
        $transaction: (...args: unknown[]) => mockTransaction(...args),
    },
}));

jest.mock("../../../services/musicbrainz", () => ({
    musicBrainzService: {
        getArtist: (...args: unknown[]) => mockGetArtist(...args),
        getReleaseGroups: (...args: unknown[]) => mockGetReleaseGroups(...args),
        getReleaseGroupsWithCredits: (...args: unknown[]) =>
            mockGetReleaseGroupsWithCredits(...args),
    },
}));

jest.mock("../../../services/lastfm", () => ({
    lastFmService: {
        getArtistCorrection: (...args: unknown[]) =>
            mockGetArtistCorrection(...args),
    },
}));

jest.mock("../../../services/albumDownloadQueueService", () => ({
    enqueueAlbumDownloadInBackground: (...args: unknown[]) =>
        mockEnqueueAlbumDownloadInBackground(...args),
}));

jest.mock("../../../utils/logger", () => ({
    logger: {
        child: () => ({
            debug: jest.fn(),
            info: (...args: unknown[]) => mockLogInfo(...args),
            warn: jest.fn(),
            error: jest.fn(),
        }),
    },
}));

import { processArtistDownloadExpansion } from "../artistDownloadExpansionProcessor";

const payload = {
    jobId: "artist-job-1",
    artistMbid: "artist-mbid-1",
    artistName: "Alias Artist",
    downloadType: "library",
    rootFolderPath: "/music",
    userId: "user-1",
} as const;

const activeArtist = {
    id: payload.jobId,
    type: "artist",
    targetMbid: payload.artistMbid,
    userId: payload.userId,
    status: { in: ["pending", "processing"] },
};

function eligibleReleaseGroup(id: string, title: string) {
    return {
        id,
        title,
        "primary-type": "Album",
        "secondary-types": [],
        "artist-credit": [{ artist: { id: payload.artistMbid } }],
    };
}

function createJob(attempts = 1, attemptsMade = 0) {
    return {
        data: payload,
        opts: { attempts },
        attemptsMade,
        progress: jest.fn().mockResolvedValue(undefined),
    } as any;
}

function transactionResult(
    active: unknown[],
    recentFailed: unknown[],
    createdId?: string,
) {
    return async (operation: (transaction: any) => Promise<unknown>) =>
        operation({
            $queryRaw: jest.fn().mockResolvedValueOnce(active),
            downloadJob: {
                findFirst: jest
                    .fn()
                    .mockResolvedValueOnce(
                        recentFailed.length ? { status: "failed" } : null,
                    ),
                create: jest.fn(async ({ data }) => ({
                    id: createdId,
                    ...data,
                })),
            },
        });
}

describe("artist download expansion processor", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockDownloadJobUpdateMany.mockReset().mockResolvedValue({ count: 1 });
        mockDownloadJobFindUnique.mockResolvedValue({
            metadata: { batchId: "batch-1", preserved: true },
        });
        mockDownloadJobUpdate.mockResolvedValue({});
        mockGetArtist.mockResolvedValue({ name: "Canonical Artist" });
        mockGetReleaseGroups.mockResolvedValue([]);
        mockGetReleaseGroupsWithCredits.mockResolvedValue([]);
        mockGetArtistCorrection.mockResolvedValue(null);
        mockAlbumFindFirst.mockResolvedValue(null);
        mockEnqueueAlbumDownloadInBackground.mockReturnValue(undefined);
    });

    it("leaves a cancelled artist untouched on redelivery", async () => {
        mockDownloadJobUpdateMany.mockResolvedValueOnce({ count: 0 });
        const job = createJob();
        await processArtistDownloadExpansion(job);
        expect(mockGetArtist).not.toHaveBeenCalled();
        expect(mockGetReleaseGroupsWithCredits).not.toHaveBeenCalled();
        expect(mockDownloadJobUpdate).not.toHaveBeenCalled();
        expect(job.progress).toHaveBeenLastCalledWith(100);
    });

    it("propagates a failed start without overwriting the current row", async () => {
        mockDownloadJobUpdateMany.mockRejectedValueOnce(
            new Error("database unavailable"),
        );
        await expect(
            processArtistDownloadExpansion(createJob(2)),
        ).rejects.toThrow("database unavailable");
        expect(mockGetArtist).not.toHaveBeenCalled();
        expect(mockDownloadJobUpdate).not.toHaveBeenCalled();
    });

    it("keeps the row active until a successful Bull retry", async () => {
        const error = new Error("temporary metadata failure");
        mockGetReleaseGroupsWithCredits.mockRejectedValueOnce(error);
        await expect(processArtistDownloadExpansion(createJob(2))).rejects.toBe(
            error,
        );
        expect(mockDownloadJobUpdate).not.toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ status: "failed" }),
            }),
        );
        expect(mockDownloadJobUpdateMany).not.toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ status: "failed" }),
            }),
        );
        await processArtistDownloadExpansion(createJob(2, 1));
        expect(mockGetReleaseGroupsWithCredits).toHaveBeenCalledTimes(2);
        expect(mockDownloadJobUpdateMany).toHaveBeenLastCalledWith({
            where: activeArtist,
            data: expect.objectContaining({ status: "completed" }),
        });
    });

    it.each(["worker-artist-expansion", "album-download"])(
        "only writes a terminal failure on the last %s attempt",
        async (queue) => {
            const error = new Error("failed");
            mockGetReleaseGroupsWithCredits
                .mockRejectedValueOnce(error)
                .mockRejectedValueOnce(error);
            for (let attempt = 0; attempt < 2; attempt++) {
                const job = {
                    ...createJob(2, attempt),
                    queue: { name: queue },
                };
                await expect(processArtistDownloadExpansion(job)).rejects.toBe(
                    error,
                );
            }
            const failures = mockDownloadJobUpdateMany.mock.calls.filter(
                ([input]) => input.data.status === "failed",
            );
            expect(failures).toHaveLength(1);
            expect(failures[0][0].where).toEqual(activeArtist);
            expect(mockDownloadJobUpdate).not.toHaveBeenCalled();
        },
    );

    it("conditionally finalizes a failed attempt start after retries run out", async () => {
        mockDownloadJobUpdateMany.mockRejectedValueOnce(
            new Error("database unavailable"),
        );
        await expect(
            processArtistDownloadExpansion(createJob(2, 1)),
        ).rejects.toThrow("database unavailable");
        expect(mockDownloadJobUpdateMany).toHaveBeenLastCalledWith({
            where: activeArtist,
            data: expect.objectContaining({ status: "failed" }),
        });
        expect(mockGetReleaseGroupsWithCredits).not.toHaveBeenCalled();
    });

    it("does not start external work after a terminal transition during metadata lookup", async () => {
        mockDownloadJobUpdateMany
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 });
        await processArtistDownloadExpansion(createJob());
        expect(mockGetArtist).not.toHaveBeenCalled();
        expect(mockGetReleaseGroupsWithCredits).not.toHaveBeenCalled();
        expect(mockDownloadJobUpdate).not.toHaveBeenCalled();
    });

    it("skips local albums, keeps remote catalog albums, and records expansion counts", async () => {
        mockGetReleaseGroupsWithCredits.mockResolvedValue([
            eligibleReleaseGroup("rg-local", "Local Album"),
            eligibleReleaseGroup("rg-remote", "Remote Album"),
            eligibleReleaseGroup("rg-queued", "Queued Album"),
            eligibleReleaseGroup("rg-recent", "Recent Failure"),
            eligibleReleaseGroup("rg-new", "New Album"),
            {
                ...eligibleReleaseGroup("rg-single", "Featured Single"),
                "primary-type": "Single",
            },
            {
                ...eligibleReleaseGroup("rg-live", "Live Album"),
                "secondary-types": ["Live"],
            },
            {
                ...eligibleReleaseGroup("rg-featured", "I'm on One"),
                "artist-credit": [
                    { artist: { id: "artist-dj-khaled" } },
                    { artist: { id: payload.artistMbid } },
                ],
            },
            {
                ...eligibleReleaseGroup("rg-no-credits", "Unknown Credits"),
                "artist-credit": undefined,
            },
        ]);
        mockAlbumFindFirst.mockImplementation(({ where }) => {
            expect(where.location).toBe("LIBRARY");
            return Promise.resolve(
                where.rgMbid === "rg-local" ? { id: "local-album" } : null,
            );
        });
        mockTransaction
            .mockImplementationOnce(transactionResult([], [], "job-remote"))
            .mockImplementationOnce(
                transactionResult([{ id: "queued-job" }], []),
            )
            .mockImplementationOnce(
                transactionResult([], [{ id: "failed-job" }]),
            )
            .mockImplementationOnce(transactionResult([], [], "job-new"));

        const job = createJob();
        await processArtistDownloadExpansion(job);

        expect(mockGetReleaseGroupsWithCredits).toHaveBeenCalledWith(
            "artist-mbid-1",
            ["album", "ep"],
            100,
        );
        expect(mockGetReleaseGroups).not.toHaveBeenCalled();
        expect(mockEnqueueAlbumDownloadInBackground).toHaveBeenCalledTimes(2);
        expect(mockEnqueueAlbumDownloadInBackground).toHaveBeenCalledWith({
            jobId: "job-remote",
            type: "album",
            mbid: "rg-remote",
            subject: "Canonical Artist - Remote Album",
            artistName: "Canonical Artist",
            artistMbid: "artist-mbid-1",
            albumTitle: "Remote Album",
        });
        expect(mockEnqueueAlbumDownloadInBackground).toHaveBeenCalledWith({
            jobId: "job-new",
            type: "album",
            mbid: "rg-new",
            subject: "Canonical Artist - New Album",
            artistName: "Canonical Artist",
            artistMbid: "artist-mbid-1",
            albumTitle: "New Album",
        });
        expect(mockDownloadJobUpdateMany).toHaveBeenLastCalledWith({
            where: activeArtist,
            data: {
                status: "completed",
                completedAt: expect.any(Date),
                metadata: {
                    batchId: "batch-1",
                    preserved: true,
                    albumCount: 2,
                    skippedInLibrary: 1,
                    skippedQueued: 1,
                    skippedRecentlyFailed: 1,
                    skippedCancelled: 0,
                    skippedIneligible: 4,
                    filteredReasons: {
                        wrong_primary_type: 1,
                        secondary_type: 1,
                        not_primary_credit: 1,
                        missing_credits: 1,
                    },
                    statusText: "Queued 2 albums",
                },
            },
        });
        expect(job.progress).toHaveBeenNthCalledWith(1, 0);
        expect(job.progress).toHaveBeenNthCalledWith(2, 100);
        expect(mockLogInfo).toHaveBeenCalledTimes(1);
        expect(mockLogInfo).toHaveBeenCalledWith(
            "Artist expansion eligibility summarized",
            {
                artistMbid: "artist-mbid-1",
                total: 9,
                albumCount: 2,
                skippedInLibrary: 1,
                skippedQueued: 1,
                skippedRecentlyFailed: 1,
                skippedCancelled: 0,
                skippedIneligible: 4,
                filteredReasons: {
                    wrong_primary_type: 1,
                    secondary_type: 1,
                    not_primary_credit: 1,
                    missing_credits: 1,
                },
            },
        );
    });

    it("persists batch metadata on each created album job", async () => {
        mockGetReleaseGroupsWithCredits.mockResolvedValue([
            eligibleReleaseGroup("rg-new", "New Album"),
        ]);
        const create = jest.fn().mockResolvedValue({ id: "job-new" });
        mockTransaction.mockImplementationOnce(async (operation: any) =>
            operation({
                $queryRaw: jest.fn().mockResolvedValueOnce([]),
                downloadJob: {
                    create,
                    findFirst: jest.fn().mockResolvedValue(null),
                },
            }),
        );

        await processArtistDownloadExpansion(createJob());

        expect(create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                type: "album",
                targetMbid: "rg-new",
                metadata: expect.objectContaining({
                    queuedVia: "album-download-queue",
                    artistMbid: "artist-mbid-1",
                    batchId: "batch-1",
                    batchArtist: "Canonical Artist",
                }),
            }),
        });
    });

    it("marks the artist row failed when discography enumeration fails", async () => {
        const error = new Error("MusicBrainz unavailable");
        mockGetReleaseGroupsWithCredits.mockRejectedValueOnce(error);

        await expect(processArtistDownloadExpansion(createJob())).rejects.toBe(
            error,
        );

        expect(mockDownloadJobUpdateMany).toHaveBeenLastCalledWith({
            where: activeArtist,
            data: {
                status: "failed",
                error: "Artist expansion failed — see server logs",
                completedAt: expect.any(Date),
                metadata: {
                    batchId: "batch-1",
                    preserved: true,
                    statusText: "Artist expansion failed — see server logs",
                },
            },
        });
    });

    it("completes with zero albums when no release groups are missing", async () => {
        await processArtistDownloadExpansion(createJob());

        expect(mockEnqueueAlbumDownloadInBackground).not.toHaveBeenCalled();
        expect(mockDownloadJobUpdateMany).toHaveBeenLastCalledWith({
            where: activeArtist,
            data: {
                status: "completed",
                completedAt: expect.any(Date),
                metadata: {
                    batchId: "batch-1",
                    preserved: true,
                    albumCount: 0,
                    skippedInLibrary: 0,
                    skippedQueued: 0,
                    skippedRecentlyFailed: 0,
                    skippedCancelled: 0,
                    skippedIneligible: 0,
                    filteredReasons: {},
                    statusText: "No missing albums to download",
                },
            },
        });
    });

    it("uses Last.fm correction when canonical MusicBrainz lookup fails", async () => {
        mockGetArtist.mockRejectedValueOnce(new Error("lookup failed"));
        mockGetArtistCorrection.mockResolvedValueOnce({
            canonicalName: "Corrected Artist",
        });
        mockGetReleaseGroupsWithCredits.mockResolvedValue([
            eligibleReleaseGroup("rg-new", "Album"),
        ]);
        mockTransaction.mockImplementationOnce(
            transactionResult([], [], "job-new"),
        );

        await processArtistDownloadExpansion(createJob());

        expect(mockEnqueueAlbumDownloadInBackground).toHaveBeenCalledWith(
            expect.objectContaining({ artistName: "Corrected Artist" }),
        );
    });
});
