const mockGet = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
jest.mock("axios", () => ({
    __esModule: true,
    default: {
        create: () => ({ get: mockGet, post: mockPost, delete: mockDelete }),
    },
}));
jest.mock("../../config", () => ({
    config: { ytmusicStreamer: { url: "http://streamer.invalid" } },
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));
import {
    watchYouTubeDownloadJobUntilTerminal,
    youtubeDownloadService as provider,
} from "../youtubeDownload";

const jobId = "729aa82df65d45e9b163bcbae7b81a31";
const browseId = "MPRE123";
const receipt = { job_id: jobId, status: "queued" };
const status = {
    job_id: jobId,
    browse_id: browseId,
    status: "completed",
    progress_pct: 100,
    total_tracks: 9,
    downloaded: 8,
    failed: 1,
    errors: [{ video_id: "v1", title: "track", track_no: 2, error: "private peer text" }],
    album_title: "Album",
    album_artist: "Artist",
    error: null,
    created_at: 123,
};

describe("YouTube Music album stops", () => {
    beforeEach(() => jest.clearAllMocks());
    it("sends one non-redirecting stop to the verified album route", async () => {
        const signal = AbortSignal.timeout(10000);
        mockDelete.mockResolvedValueOnce({
            data: { ...status, status: "cancelled" },
        });
        const result = await provider.cancelAlbumDownload(
            jobId,
            browseId,
            signal,
        );
        expect(result).toMatchObject({ jobId, browseId, status: "cancelled" });
        expect(mockDelete).toHaveBeenCalledTimes(1);
        expect(mockDelete).toHaveBeenCalledWith(
            "/yt/download/album/" + jobId,
            expect.objectContaining({
                signal,
                maxRedirects: 0,
                timeout: expect.any(Number),
            }),
        );
    });
    it.each([{ job_id: "3".repeat(32) }, { browse_id: "another" }])(
        "rejects an unrelated stop reply %j",
        async (patch) => {
            mockDelete.mockResolvedValueOnce({
                data: { ...status, status: "cancelled", ...patch },
            });
            await expect(
                provider.cancelAlbumDownload(
                    jobId,
                    browseId,
                    AbortSignal.timeout(10000),
                ),
            ).rejects.toThrow("Invalid YouTube album status");
        },
    );
    it.each([
        ["../other", browseId],
        [jobId, " "],
    ])("fails closed for invalid saved identifiers %#", async (id, album) => {
        await expect(
            provider.cancelAlbumDownload(id, album, AbortSignal.timeout(10000)),
        ).rejects.toThrow("Invalid YouTube album");
        expect(mockDelete).not.toHaveBeenCalled();
    });
    it("passes the shared stop deadline to the preflight status read", async () => {
        const signal = AbortSignal.timeout(10000);
        mockGet.mockResolvedValueOnce({ data: status });
        await provider.getAlbumDownloadJobStatus(jobId, browseId, signal);
        expect(mockGet).toHaveBeenCalledWith(
            "/yt/download/album/" + jobId,
            expect.objectContaining({ signal, maxRedirects: 0 }),
        );
    });
});

describe("YouTube album receipts", () => {
    it("passes the release group to the album tagger", async () => {
        const mbid = "01234567-89ab-cdef-0123-456789abcdef";
        mockPost.mockResolvedValueOnce({ data: receipt });
        await provider.startAlbumDownload(browseId, "mp3", "HIGH", mbid);
        expect(mockPost).toHaveBeenCalledWith(
            "/yt/download/album",
            expect.objectContaining({ release_group_id: mbid }),
            expect.anything(),
        );
    });

    it("validates the start receipt with bounded non-redirecting requests", async () => {
        mockPost.mockResolvedValueOnce({ data: receipt });
        await expect(provider.startAlbumDownload(browseId)).resolves.toEqual({
            jobId,
            status: "queued",
        });
        expect(mockPost).toHaveBeenCalledWith(
            "/yt/download/album",
            { browse_id: browseId, format: "mp3", quality: "HIGH" },
            expect.objectContaining({
                maxRedirects: 0,
                timeout: expect.any(Number),
            }),
        );
    });
    it.each([
        null,
        { ...receipt, job_id: "" },
        { ...receipt, job_id: "not-an-id" },
        { ...receipt, status: "abandoned" },
    ])("rejects an invalid start receipt %#", async (data) => {
        mockPost.mockResolvedValueOnce({ data });
        await expect(provider.startAlbumDownload(browseId)).rejects.toThrow(
            "Invalid YouTube album receipt",
        );
    });
    it("does not submit an empty browse identifier", async () => {
        await expect(provider.startAlbumDownload("   ")).rejects.toThrow(
            "Invalid YouTube album",
        );
        expect(mockPost).not.toHaveBeenCalled();
    });
    it("accepts only the requested transfer and sanitizes track errors", async () => {
        mockGet.mockResolvedValueOnce({ data: status });
        const result = await provider.getAlbumDownloadJobStatus(
            jobId,
            browseId,
        );
        expect(result).toMatchObject({
            jobId,
            browseId,
            status: "completed",
            progressPct: 100,
            totalTracks: 9,
            downloaded: 8,
            failed: 1,
            errors: [
                {
                    videoId: "v1",
                    title: "track",
                    trackNo: 2,
                    error: "Track download failed",
                },
            ],
        });
        expect(mockGet).toHaveBeenCalledWith(
            `/yt/download/album/${jobId}`,
            expect.objectContaining({
                maxRedirects: 0,
                timeout: expect.any(Number),
            }),
        );
        expect(JSON.stringify(result)).not.toContain("private peer text");
    });
    it.each([
        { job_id: "1".repeat(32) },
        { browse_id: "other" },
        { status: "bogus" },
        { progress_pct: 101 },
        { downloaded: -1 },
        { failed: "1" },
        { total_tracks: 1 },
        { downloaded: 7 },
    ])("rejects mismatched or inconsistent status %#", async (patch) => {
        mockGet.mockResolvedValueOnce({ data: { ...status, ...patch } });
        await expect(
            provider.getAlbumDownloadJobStatus(jobId, browseId),
        ).rejects.toThrow("Invalid YouTube album status");
    });
    it("keeps an in-progress snapshot while some tracks are unfinished", async () => {
        mockGet.mockResolvedValueOnce({
            data: {
                ...status,
                status: "downloading",
                progress_pct: 25.5,
                downloaded: 1,
            },
        });
        await expect(
            provider.getAlbumDownloadJobStatus(jobId, browseId),
        ).resolves.toMatchObject({ jobId, browseId, progressPct: 25.5 });
    });
    it("stops polling a mismatched album without waiting for the full deadline", async () => {
        mockGet.mockResolvedValue({
            data: { ...status, browse_id: "foreign" },
        });
        const getStatus = () =>
            provider.getAlbumDownloadJobStatus(jobId, browseId);
        const sleep = jest.fn(async () => {});
        const outcome = await watchYouTubeDownloadJobUntilTerminal(
            jobId,
            getStatus,
            { intervalMs: 5, timeoutMs: 30, sleep },
        );
        expect(outcome).toBe("failed");
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
    });
    it("never sends a malformed persisted identifier", async () => {
        await expect(
            provider.getAlbumDownloadJobStatus("../other", browseId),
        ).rejects.toThrow("Invalid YouTube album");
        expect(mockGet).not.toHaveBeenCalled();
    });
});
