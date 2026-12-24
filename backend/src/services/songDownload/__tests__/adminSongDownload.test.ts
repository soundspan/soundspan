const mockCreateJob = jest.fn();
const mockEnqueue = jest.fn();
const mockFindTrack = jest.fn();
const mockUpdateMany = jest.fn();
jest.mock("../../download/activeDownloadJob", () => ({
    createOrReuseActiveJob: mockCreateJob,
}));
jest.mock("../songDownloadQueueService", () => ({
    enqueueSongDownloadInBackground: mockEnqueue,
}));
jest.mock("../../coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));
jest.mock("../../../utils/playlistLogger", () => ({ sessionLog: jest.fn() }));
jest.mock("../../../utils/db", () => ({
    prisma: {
        trackTidal: { findUnique: mockFindTrack },
        downloadJob: { updateMany: mockUpdateMany },
    },
}));

import type { DownloadJob } from "@prisma/client";
import { queueAdminTidalSong, retrySongDownload } from "../adminSongDownload";

beforeEach(() => {
    jest.resetAllMocks();
    mockCreateJob.mockResolvedValue({ job: { id: "new" }, duplicate: false });
    mockUpdateMany.mockResolvedValue({ count: 1 });
});

describe("queueAdminTidalSong", () => {
    it("names the song from its TIDAL row and queues the saved job", async () => {
        mockFindTrack.mockResolvedValueOnce({
            title: "Song",
            artist: "Artist",
            album: "Album",
        });

        await expect(queueAdminTidalSong("admin-1", 42)).resolves.toBe(
            "queued",
        );

        expect(mockCreateJob).toHaveBeenCalledWith(
            {
                userId: "admin-1",
                subject: "Artist - Song",
                type: "track",
                targetMbid: "tidal:42",
                status: "pending",
                cleared: false,
                metadata: {
                    queuedVia: "song-download-queue",
                    currentSource: "tidal",
                    downloadType: "library",
                    songTitle: "Song",
                    artistName: "Artist",
                    albumTitle: "Album",
                    automatic: false,
                    statusText: "Queued",
                },
            },
            undefined,
        );
        expect(mockEnqueue).toHaveBeenCalledWith("new");
    });

    it.each([null, { title: "Unknown", artist: "Unknown", album: "Unknown" }])(
        "names a song by its id when its row is %j",
        async (track) => {
            mockFindTrack.mockResolvedValueOnce(track);
            await queueAdminTidalSong("admin-1", 42);
            expect(mockCreateJob.mock.calls[0][0]).toMatchObject({
                subject: "TIDAL track 42",
                metadata: { songTitle: undefined, artistName: undefined },
            });
        },
    );

    it("does not queue a song that already has an active job", async () => {
        mockFindTrack.mockResolvedValueOnce(null);
        mockCreateJob.mockResolvedValueOnce({
            job: { id: "active" },
            duplicate: true,
        });
        await expect(queueAdminTidalSong("admin-1", 42)).resolves.toBe(
            "already-queued",
        );
        expect(mockEnqueue).not.toHaveBeenCalled();
    });
});

describe("retrySongDownload", () => {
    const failed = {
        id: "old",
        targetMbid: "ytmusic:dQw4w9WgXcQ",
        metadata: {
            songTitle: "Song",
            artistName: "Artist",
            albumTitle: "Album",
            automatic: true,
            relativePath: "Artist/Album/01. Song.mp3",
        },
    } as unknown as DownloadJob;

    it("starts a clean job with the same file rules and dismisses the old row", async () => {
        await expect(retrySongDownload(failed, "admin-1")).resolves.toEqual({
            jobId: "new",
        });
        const data = mockCreateJob.mock.calls[0][0];
        expect(data).toMatchObject({
            targetMbid: "ytmusic:dQw4w9WgXcQ",
            metadata: { currentSource: "youtube", automatic: true },
        });
        expect(data.metadata).not.toHaveProperty("relativePath");
        expect(mockEnqueue).toHaveBeenCalledWith("new");
        expect(mockUpdateMany).toHaveBeenCalledWith({
            where: {
                id: "old",
                userId: "admin-1",
                status: { in: ["failed", "exhausted"] },
            },
            data: { cleared: true },
        });
    });

    it("keeps the upgrade that the failed job was meant to do", async () => {
        const upgrade = {
            replacesTrackId: "track-1",
            replacesPath: "Artist/Album/01. Song.mp3",
            replacesIdentity: "ytmusic:dQw4w9WgXcQ",
            recordingTitle: "Song",
            recordingArtist: "Artist",
            recordingAlbum: "Album",
            recordingDuration: 200,
        };
        await retrySongDownload(
            {
                ...failed,
                targetMbid: "tidal:42",
                metadata: { ...(failed.metadata as object), ...upgrade },
            } as DownloadJob,
            "admin-1",
        );
        expect(mockCreateJob.mock.calls[0][0].metadata).toMatchObject(upgrade);
    });

    it("joins the active job of the same song", async () => {
        mockCreateJob.mockResolvedValueOnce({
            job: { id: "active" },
            duplicate: true,
        });
        await expect(retrySongDownload(failed, "admin-1")).resolves.toEqual({
            jobId: "active",
        });
        expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it("keeps the old row when the new job cannot be saved", async () => {
        mockCreateJob.mockRejectedValueOnce(new Error("database unavailable"));
        await expect(retrySongDownload(failed, "admin-1")).rejects.toThrow();
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it("refuses a row without a readable song", async () => {
        await expect(
            retrySongDownload({ ...failed, targetMbid: "mbid" }, "admin-1"),
        ).resolves.toBeNull();
        expect(mockCreateJob).not.toHaveBeenCalled();
    });
});
