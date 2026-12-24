const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("axios", () => ({
    __esModule: true,
    default: { create: () => ({ get: mockGet, post: mockPost }) },
}));
jest.mock("../../config", () => ({
    config: { ytmusicStreamer: { url: "http://streamer.invalid" } },
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));
import { OutdatedSidecarError } from "../download/outdatedSidecar";
import {
    watchYouTubeDownloadJobUntilTerminal,
    youtubeDownloadService as provider,
} from "../youtubeDownload";

const videoId = "dQw4w9WgXcQ";
const jobId = "729aa82df65d45e9b163bcbae7b81a31";
const song = {
    video_id: videoId,
    title: "Song",
    artists: ["Artist"],
    album_browse_id: "MPRE123",
    album_title: "Album",
    album_artist: "Artist",
    year: "2024",
    track_number: 3,
    duration: 212,
};
const snapshot = {
    job_id: jobId,
    video_id: videoId,
    status: "completed",
    progress_pct: 100,
    relative_path: "Artist/Album/03. Song.mp3",
    existing_file: null,
    title: "Song",
    error: null,
    created_at: 123,
};
const bounded = expect.objectContaining({
    maxRedirects: 0,
    timeout: expect.any(Number),
});

beforeEach(() => jest.clearAllMocks());

describe("YouTube song lookup", () => {
    it("maps the catalog entry of the requested song", async () => {
        mockGet.mockResolvedValueOnce({ data: song });
        await expect(provider.getSong(videoId)).resolves.toEqual({
            videoId,
            title: "Song",
            artists: ["Artist"],
            albumBrowseId: "MPRE123",
            albumTitle: "Album",
            albumArtist: "Artist",
            year: "2024",
            trackNumber: 3,
            duration: 212,
        });
        expect(mockGet).toHaveBeenCalledWith(`/yt/song/${videoId}`, bounded);
    });

    it("tells a video that is not a song apart from an outage", async () => {
        mockGet.mockRejectedValueOnce({
            response: { status: 404, data: { error: "not_a_catalog_song" } },
        });
        await expect(provider.getSong(videoId)).resolves.toBeNull();

        const outage = { response: { status: 502 } };
        mockGet.mockRejectedValueOnce(outage);
        await expect(provider.getSong(videoId)).rejects.toBe(outage);
    });

    it.each([{ video_id: "otherVideo1" }, { title: "" }, { artists: null }])(
        "rejects an unrelated or incomplete song %j",
        async (patch) => {
            mockGet.mockResolvedValueOnce({ data: { ...song, ...patch } });
            await expect(provider.getSong(videoId)).rejects.toThrow(
                "Invalid YouTube song",
            );
        },
    );
});

describe("an outdated YouTube Music sidecar", () => {
    const missingRoute = {
        response: { status: 404, data: { detail: "Not Found" } },
    };

    it("is never mistaken for a video that is not a song", async () => {
        mockGet.mockRejectedValueOnce(missingRoute);
        await expect(provider.getSong(videoId)).rejects.toBeInstanceOf(
            OutdatedSidecarError,
        );
    });

    it("cannot start a song download", async () => {
        mockPost.mockRejectedValueOnce(missingRoute);
        await expect(
            provider.startSongDownload(videoId),
        ).rejects.toBeInstanceOf(OutdatedSidecarError);
    });
});

describe("YouTube song transfers", () => {
    it("starts a transfer and returns its receipt", async () => {
        mockPost.mockResolvedValueOnce({
            data: { job_id: jobId, status: "queued" },
        });
        await expect(provider.startSongDownload(videoId)).resolves.toEqual({
            jobId,
            status: "queued",
        });
        expect(mockPost).toHaveBeenCalledWith(
            "/yt/download/song",
            { video_id: videoId },
            bounded,
        );
    });

    it.each([null, { job_id: jobId, status: "lost" }, { status: "queued" }])(
        "rejects the invalid receipt %j",
        async (data) => {
            mockPost.mockResolvedValueOnce({ data });
            await expect(provider.startSongDownload(videoId)).rejects.toThrow(
                "Invalid YouTube song receipt",
            );
        },
    );

    it.each([null, "same_track", "other_file"])(
        "reports the library file with existing_file %s",
        async (existing_file) => {
            mockGet.mockResolvedValueOnce({
                data: { ...snapshot, existing_file },
            });
            await expect(
                provider.getSongDownloadJobStatus(jobId, videoId),
            ).resolves.toMatchObject({
                jobId,
                videoId,
                status: "completed",
                relativePath: "Artist/Album/03. Song.mp3",
                existingFile: existing_file,
            });
            expect(mockGet).toHaveBeenCalledWith(
                `/yt/download/song/${jobId}`,
                bounded,
            );
        },
    );

    it.each([
        ["failed", "not_a_catalog_song", "not_a_catalog_song"],
        ["failed", "no_safe_publish", "no_safe_publish"],
        ["failed", "private peer text", null],
        ["cancelled", "shutdown", null],
    ])(
        "reports a %s transfer with %s as the refusal %s",
        async (state, error, refusal) => {
            mockGet.mockResolvedValueOnce({
                data: {
                    ...snapshot,
                    status: state,
                    progress_pct: 0,
                    relative_path: null,
                    title: "",
                    error,
                },
            });
            await expect(
                provider.getSongDownloadJobStatus(jobId, videoId),
            ).resolves.toMatchObject({
                status: state,
                refusal,
                error: state === "failed" ? "Song download failed" : null,
            });
        },
    );

    it.each([
        { job_id: "another" },
        { video_id: "otherVideo1" },
        { relative_path: null },
        { existing_file: "replaced" },
        { progress_pct: 101 },
    ])("stops polling after the unusable status %j", async (patch) => {
        mockGet.mockResolvedValue({ data: { ...snapshot, ...patch } });
        const sleep = jest.fn(async () => {});
        await expect(
            watchYouTubeDownloadJobUntilTerminal(
                jobId,
                (id) => provider.getSongDownloadJobStatus(id, videoId),
                { intervalMs: 5, timeoutMs: 30, sleep },
            ),
        ).resolves.toBe("failed");
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
    });
});
