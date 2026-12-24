const mockDownloadTrack = jest.fn();
const mockStart = jest.fn();
const mockStatus = jest.fn();
const mockWatch = jest.fn();
jest.mock("../../tidal", () => ({
    tidalService: { downloadTrack: mockDownloadTrack },
}));
jest.mock("../../youtubeDownload", () => ({
    youtubeDownloadService: {
        startSongDownload: mockStart,
        getSongDownloadJobStatus: mockStatus,
    },
    watchYouTubeDownloadJobUntilTerminal: mockWatch,
}));

import { TidalTrackRefusedError } from "../../download/tidalTrackTransfer";
import { downloadSong } from "../songProviderDownload";

const tidal = { provider: "tidal", trackId: 42 } as const;
const youtube = { provider: "youtube", videoId: "dQw4w9WgXcQ" } as const;
const file = {
    relativePath: "Artist/Album/01. Song.flac",
    existingFile: null,
    quality: "LOSSLESS",
};

/** Answer one status poll, then end the watch like the real watcher does. */
function endTransfer(outcome: string, status: Record<string, unknown>) {
    mockStart.mockResolvedValueOnce({ jobId: "transfer", status: "queued" });
    mockStatus.mockResolvedValueOnce(status);
    mockWatch.mockImplementationOnce(async (id, getStatus) => {
        await getStatus(id);
        return outcome;
    });
}

beforeEach(() => jest.resetAllMocks());

describe("downloadSong", () => {
    it("passes the file rules to TIDAL and returns its file", async () => {
        mockDownloadTrack.mockResolvedValueOnce(file);
        const options = { keepExistingFiles: true };
        await expect(downloadSong(tidal, options)).resolves.toEqual(file);
        expect(mockDownloadTrack).toHaveBeenCalledWith(42, options);
    });

    it.each([
        [{ response: { status: 500 } }, true, { httpStatus: 500 }],
        [{ response: { status: 400 } }, true, { httpStatus: 400 }],
        [{ code: "ECONNREFUSED" }, true, { code: "ECONNREFUSED" }],
        [{ response: { status: 404 } }, false, { httpStatus: 404 }],
        [{ response: { status: 422 } }, false, { httpStatus: 422 }],
    ])(
        "classifies the TIDAL failure %j",
        async (error, retryable, diagnostic) => {
            mockDownloadTrack.mockRejectedValueOnce(error);
            await expect(downloadSong(tidal, {})).rejects.toMatchObject({
                failure: "TIDAL download failed",
                retryable,
                diagnostic,
            });
        },
    );

    it.each([
        ["lossless_unavailable", "Song is not available in lossless quality"],
        ["no_safe_publish", "The music folder cannot add files safely"],
    ] as const)(
        "does not retry the TIDAL refusal %s",
        async (code, failure) => {
            mockDownloadTrack.mockRejectedValueOnce(
                new TidalTrackRefusedError(code),
            );
            await expect(downloadSong(tidal, {})).rejects.toMatchObject({
                failure,
                retryable: false,
            });
        },
    );

    it("waits at most 30 minutes for a YouTube Music transfer", async () => {
        endTransfer("completed", {
            relativePath: "Artist/Album/01. Song.mp3",
            existingFile: "same_track",
        });
        await expect(downloadSong(youtube, {})).resolves.toEqual({
            relativePath: "Artist/Album/01. Song.mp3",
            existingFile: "same_track",
            quality: null,
        });
        expect(mockStart).toHaveBeenCalledWith("dQw4w9WgXcQ");
        expect(mockWatch).toHaveBeenCalledWith(
            "transfer",
            expect.any(Function),
            { timeoutMs: 30 * 60_000 },
        );
    });

    it.each([
        ["not_a_catalog_song", "Video is not a song on YouTube Music"],
        ["no_safe_publish", "The music folder cannot add files safely"],
    ])("does not retry the YouTube refusal %s", async (refusal, failure) => {
        endTransfer("failed", { refusal });
        await expect(downloadSong(youtube, {})).rejects.toMatchObject({
            failure,
            retryable: false,
        });
    });

    it.each(["failed", "gone", "timeout"])(
        "retries a transfer that ended as %s",
        async (outcome) => {
            endTransfer(outcome, { refusal: null });
            await expect(downloadSong(youtube, {})).rejects.toMatchObject({
                message: "YouTube Music download failed",
                retryable: true,
                diagnostic: { code: `transfer_${outcome}` },
            });
        },
    );

    it.each([
        [400, false],
        [503, true],
    ])("classifies a start refused with HTTP %i", async (status, retryable) => {
        mockStart.mockRejectedValueOnce({ response: { status } });
        await expect(downloadSong(youtube, {})).rejects.toMatchObject({
            failure: "YouTube Music download failed",
            retryable,
        });
        expect(mockWatch).not.toHaveBeenCalled();
    });
});
