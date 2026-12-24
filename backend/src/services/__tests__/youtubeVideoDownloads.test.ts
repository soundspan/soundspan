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
import { youtubeDownloadService as provider } from "../youtubeDownload";

const videoId = "dQw4w9WgXcQ";
const reply = {
    job_id: "job/1",
    video_id: videoId,
    status: "completed",
    progress_pct: 100,
    file_path: "/downloads/Video.mp3",
    title: "Video",
    error: null,
    already_existed: true,
    source: "Playlist",
    created_at: 123,
};
const job = {
    jobId: "job/1",
    videoId,
    status: "completed",
    progressPct: 100,
    filePath: "/downloads/Video.mp3",
    title: "Video",
    error: null,
    alreadyExisted: true,
    source: "Playlist",
    createdAt: 123,
};

beforeEach(() => jest.resetAllMocks());

describe("starting a video download", () => {
    it("asks for a high-quality MP3 by default", async () => {
        mockPost.mockResolvedValueOnce({
            data: { job_id: "job-1", status: "queued" },
        });
        await expect(provider.startDownload(videoId)).resolves.toEqual({
            jobId: "job-1",
            status: "queued",
        });
        expect(mockPost).toHaveBeenCalledWith("/yt/download", {
            video_id: videoId,
            format: "mp3",
            quality: "HIGH",
        });
    });

    it("names the playlist that the video belongs to", async () => {
        mockPost.mockResolvedValueOnce({
            data: { job_id: "job-1", status: "queued" },
        });
        await provider.startDownload(videoId, "opus", "LOW", "Mix", "playlist");
        expect(mockPost).toHaveBeenCalledWith("/yt/download", {
            video_id: videoId,
            format: "opus",
            quality: "LOW",
            source: "Mix",
            source_kind: "playlist",
        });
    });
});

describe("the state of video downloads", () => {
    it("reads one job by its encoded id", async () => {
        mockGet.mockResolvedValueOnce({ data: reply });
        await expect(provider.getDownloadJobStatus("job/1")).resolves.toEqual(
            job,
        );
        expect(mockGet).toHaveBeenCalledWith("/yt/download/job%2F1");
    });

    it("fills in what a queued job does not know yet", async () => {
        mockGet.mockResolvedValueOnce({
            data: { job_id: "job-1", video_id: videoId, status: "queued" },
        });
        await expect(provider.getDownloadJobStatus("job-1")).resolves.toEqual({
            jobId: "job-1",
            videoId,
            status: "queued",
            progressPct: 0,
            filePath: null,
            title: "",
            error: null,
            alreadyExisted: false,
            source: null,
            createdAt: null,
        });
    });

    it("lists every job", async () => {
        mockGet.mockResolvedValueOnce({ data: { jobs: [reply] } });
        await expect(provider.listDownloads()).resolves.toEqual([job]);
        expect(mockGet).toHaveBeenCalledWith("/yt/downloads");
    });

    it.each([null, {}, { jobs: "none" }])(
        "lists nothing for the malformed reply %j",
        async (data) => {
            mockGet.mockResolvedValueOnce({ data });
            await expect(provider.listDownloads()).resolves.toEqual([]);
        },
    );

    it("cancels a job and returns its new state", async () => {
        mockDelete.mockResolvedValueOnce({
            data: { ...reply, status: "cancelled" },
        });
        await expect(provider.cancelDownload("job/1")).resolves.toEqual({
            ...job,
            status: "cancelled",
        });
        expect(mockDelete).toHaveBeenCalledWith("/yt/downloads/job%2F1");
    });
});

describe("video sources", () => {
    it("passes a playlist address as a parameter", async () => {
        const playlist = { kind: "playlist", entries: [], truncated: false };
        const url = "https://www.youtube.com/playlist?list=PL1&x=2";
        mockGet.mockResolvedValueOnce({ data: playlist });
        await expect(provider.getPlaylistInfo(url)).resolves.toEqual(playlist);
        expect(mockGet).toHaveBeenCalledWith("/yt/playlist-info", {
            params: { url },
        });
    });

    it.each([
        [undefined, `/yt/proxy/${videoId}`],
        ["HIGH", `/yt/proxy/${videoId}?quality=HIGH`],
    ])("builds the stream path for quality %s", (quality, expected) => {
        expect(provider.getStreamProxyPath(videoId, quality)).toBe(expected);
    });

    it("streams the requested range and quality", async () => {
        const response = { status: 206 };
        mockGet.mockResolvedValueOnce(response);
        await expect(
            provider.getStreamProxy(videoId, "HIGH", "bytes=0-99"),
        ).resolves.toBe(response);
        expect(mockGet).toHaveBeenCalledWith(
            `/yt/proxy/${videoId}`,
            expect.objectContaining({
                params: { quality: "HIGH" },
                headers: { Range: "bytes=0-99" },
                responseType: "stream",
            }),
        );
    });

    it("streams the whole file without a range", async () => {
        mockGet.mockResolvedValueOnce({ status: 200 });
        await provider.getStreamProxy(videoId);
        expect(mockGet).toHaveBeenCalledWith(
            `/yt/proxy/${videoId}`,
            expect.objectContaining({ params: {}, headers: {} }),
        );
    });
});
