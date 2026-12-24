const mockDownloadTrack = jest.fn();
const mockSaveSong = jest.fn();
const mockStart = jest.fn();
const mockStatus = jest.fn();
const mockWatch = jest.fn();
jest.mock("../../tidal", () => ({
    tidalService: { downloadTrack: mockDownloadTrack, saveSong: mockSaveSong },
}));
jest.mock("../../youtubeDownload", () => ({
    youtubeDownloadService: {
        startSongDownload: mockStart,
        getSongDownloadJobStatus: mockStatus,
    },
    watchYouTubeDownloadJobUntilTerminal: mockWatch,
}));

import { OutdatedSidecarError } from "../../download/outdatedSidecar";
import { TidalTrackRefusedError } from "../../download/tidalTrackTransfer";
import { downloadSong } from "../songProviderDownload";

const tidal = { provider: "tidal", trackId: 42 } as const;
const youtube = { provider: "youtube", videoId: "dQw4w9WgXcQ" } as const;
const options = { automatic: true };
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
    it.each([
        [{ automatic: true }, false],
        [{ automatic: true, requireLossless: true }, true],
        [{ automatic: false, requireLossless: true }, true],
    ])(
        "saves %j through the endpoint that keeps existing files",
        async (options, requireLossless) => {
            mockSaveSong.mockResolvedValueOnce(file);
            await expect(downloadSong(tidal, options)).resolves.toEqual(file);
            expect(mockSaveSong).toHaveBeenCalledWith(42, { requireLossless });
            expect(mockDownloadTrack).not.toHaveBeenCalled();
        },
    );

    it("refreshes files only for a download that an admin started", async () => {
        mockDownloadTrack.mockResolvedValueOnce(file);
        await expect(
            downloadSong(tidal, { automatic: false }),
        ).resolves.toEqual(file);
        expect(mockDownloadTrack).toHaveBeenCalledWith(42);
        expect(mockSaveSong).not.toHaveBeenCalled();
    });

    it("never falls back to the refreshing endpoint", async () => {
        mockSaveSong.mockRejectedValueOnce(new OutdatedSidecarError("TIDAL"));
        await expect(
            downloadSong(tidal, { automatic: true }),
        ).rejects.toMatchObject({
            failure: "The TIDAL sidecar needs an update",
            retryable: false,
        });
        expect(mockDownloadTrack).not.toHaveBeenCalled();
    });

    it("does not retry an outdated YouTube Music sidecar", async () => {
        mockStart.mockRejectedValueOnce(
            new OutdatedSidecarError("YouTube Music"),
        );
        await expect(downloadSong(youtube, options)).rejects.toMatchObject({
            failure: "The YouTube Music sidecar needs an update",
            retryable: false,
        });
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
            mockSaveSong.mockRejectedValueOnce(error);
            await expect(downloadSong(tidal, options)).rejects.toMatchObject({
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
            mockSaveSong.mockRejectedValueOnce(
                new TidalTrackRefusedError(code),
            );
            await expect(downloadSong(tidal, options)).rejects.toMatchObject({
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
        await expect(downloadSong(youtube, options)).resolves.toEqual({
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
        await expect(downloadSong(youtube, options)).rejects.toMatchObject({
            failure,
            retryable: false,
        });
    });

    it.each(["failed", "gone", "timeout"])(
        "retries a transfer that ended as %s",
        async (outcome) => {
            endTransfer(outcome, { refusal: null });
            await expect(downloadSong(youtube, options)).rejects.toMatchObject({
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
        await expect(downloadSong(youtube, options)).rejects.toMatchObject({
            failure: "YouTube Music download failed",
            retryable,
        });
        expect(mockWatch).not.toHaveBeenCalled();
    });
});
