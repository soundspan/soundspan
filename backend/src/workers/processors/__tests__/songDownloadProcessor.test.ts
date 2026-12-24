const mockFindUnique = jest.fn();
const mockUpdateMany = jest.fn();
const mockDownloadSong = jest.fn();
const mockRequestScan = jest.fn();
jest.mock("../../../config", () => ({
    config: { music: { musicPath: "/music" } },
}));
jest.mock("../../../utils/db", () => ({
    prisma: {
        downloadJob: { findUnique: mockFindUnique, updateMany: mockUpdateMany },
    },
}));
jest.mock("../../../services/songDownload/songProviderDownload", () => ({
    downloadSong: mockDownloadSong,
}));
jest.mock("../../../services/libraryFileScan", () => ({
    requestLibraryFileScan: mockRequestScan,
}));

import type { Job } from "bull";
import { SongDownloadError } from "../../../services/songDownload/songDownloadError";
import {
    finalizeSongDownloadFailure,
    processSongDownload,
} from "../songDownloadProcessor";

const file = {
    relativePath: "Artist/Album/01. Song.flac",
    existingFile: null,
    quality: "LOSSLESS",
};
const metadata = {
    queuedVia: "song-download-queue",
    currentSource: "tidal",
    automatic: true,
};
const row = {
    id: "song-1",
    userId: "user-1",
    type: "track",
    targetMbid: "tidal:42",
    status: "pending",
    metadata,
};

function bullJob(data: unknown = { jobId: "song-1" }) {
    return { data, discard: jest.fn() } as unknown as Job<unknown> & {
        discard: jest.Mock;
    };
}

/** The stored row. The mocked client reads and updates it like PostgreSQL. */
let stored: Record<string, unknown> | null = row;

function writes() {
    return mockUpdateMany.mock.calls.map(([{ data }]) => data);
}

beforeEach(() => {
    jest.resetAllMocks();
    stored = row;
    const isActive = () =>
        stored?.status === "pending" || stored?.status === "processing";
    mockFindUnique.mockImplementation(async () =>
        isActive() ? { ...stored } : null,
    );
    mockUpdateMany.mockImplementation(async ({ data }) => {
        if (!isActive()) return { count: 0 };
        stored = { ...stored, ...data };
        return { count: 1 };
    });
    mockDownloadSong.mockResolvedValue(file);
    mockRequestScan.mockResolvedValue(undefined);
});

describe("processSongDownload", () => {
    it("downloads, records and indexes the song before completing its row", async () => {
        await processSongDownload(bullJob());

        expect(mockDownloadSong).toHaveBeenCalledWith(
            { provider: "tidal", trackId: 42 },
            { automatic: true },
        );
        const [started, processing, recorded, completed] = writes();
        expect(started).toEqual({ startedAt: expect.any(Date) });
        expect(processing).toMatchObject({ status: "processing" });
        expect(recorded.metadata).toMatchObject({ ...metadata, ...file });
        expect(mockRequestScan).toHaveBeenCalledWith(
            "user-1",
            [file.relativePath],
            "song-download",
            { intoLibrary: true },
        );
        expect(completed).toMatchObject({
            status: "completed",
            error: null,
            metadata: { ...metadata, ...file, statusText: "Downloaded" },
        });
        expect(mockRequestScan.mock.invocationCallOrder[0]).toBeLessThan(
            mockUpdateMany.mock.invocationCallOrder[3],
        );
    });

    it.each([
        [false, false],
        [true, true],
        [undefined, true],
    ])(
        "treats a job marked automatic %p as automatic: %p",
        async (automatic, expected) => {
            stored = {
                ...row,
                metadata: { ...metadata, automatic },
            };
            await processSongDownload(bullJob());
            expect(mockDownloadSong).toHaveBeenCalledWith(expect.anything(), {
                automatic: expected,
            });
        },
    );

    it.each([
        ["missing or finished", null],
        [
            "owned by another queue",
            { ...row, metadata: { currentSource: "tidal" } },
        ],
    ])("skips a row that is %s", async (_case, found) => {
        stored = found;
        await processSongDownload(bullJob());
        expect(mockUpdateMany).not.toHaveBeenCalled();
        expect(mockDownloadSong).not.toHaveBeenCalled();
    });

    it("skips a row that ends before the attempt starts", async () => {
        mockUpdateMany.mockResolvedValueOnce({ count: 0 });
        await processSongDownload(bullJob());
        expect(mockDownloadSong).not.toHaveBeenCalled();
    });

    it("resumes after a recorded download without fetching the song again", async () => {
        stored = {
            ...row,
            status: "processing",
            metadata: { ...metadata, ...file },
        };
        await processSongDownload(bullJob());
        expect(mockDownloadSong).not.toHaveBeenCalled();
        expect(mockRequestScan).toHaveBeenCalledTimes(1);
        expect(writes().at(-1)).toMatchObject({ status: "completed" });
    });

    it("indexes a finished file even if its row ended meanwhile", async () => {
        mockDownloadSong.mockImplementationOnce(async () => {
            stored = { ...stored, status: "failed" };
            return file;
        });
        await processSongDownload(bullJob());
        expect(mockRequestScan).toHaveBeenCalledTimes(1);
    });

    it("keeps the row active when the scan cannot be queued", async () => {
        mockRequestScan.mockRejectedValueOnce(new Error("redis unavailable"));
        const job = bullJob();
        await expect(processSongDownload(job)).rejects.toThrow();
        expect(writes().some(({ status }) => status === "completed")).toBe(
            false,
        );
        expect(job.discard).not.toHaveBeenCalled();
    });

    it.each(["../outside/Song.flac", "/etc/passwd", "."])(
        "refuses the provider path %s for good",
        async (relativePath) => {
            mockDownloadSong.mockResolvedValueOnce({ ...file, relativePath });
            const job = bullJob();
            await expect(processSongDownload(job)).rejects.toMatchObject({
                failure: "Downloaded file is outside the music library",
            });
            expect(job.discard).toHaveBeenCalledTimes(1);
            expect(mockRequestScan).not.toHaveBeenCalled();
        },
    );

    it("does not contact a provider for an unreadable target", async () => {
        stored = { ...row, targetMbid: "tidal:x" };
        const job = bullJob();
        await expect(processSongDownload(job)).rejects.toMatchObject({
            failure: "Song target is not valid",
        });
        expect(job.discard).toHaveBeenCalledTimes(1);
        expect(mockDownloadSong).not.toHaveBeenCalled();
    });

    it.each([
        [false, 1],
        [true, 0],
    ])(
        "with a retryable %p failure discards the job %i times",
        async (retryable, discards) => {
            const failure = new SongDownloadError(
                "TIDAL download failed",
                retryable,
            );
            mockDownloadSong.mockRejectedValueOnce(failure);
            const job = bullJob();
            await expect(processSongDownload(job)).rejects.toBe(failure);
            expect(job.discard).toHaveBeenCalledTimes(discards);
        },
    );
});

describe("finalizeSongDownloadFailure", () => {
    it.each([
        [
            new SongDownloadError(
                "Video is not a song on YouTube Music",
                false,
            ),
            "Video is not a song on YouTube Music",
        ],
        [new Error("token=secret at 10.0.0.1"), "Download failed"],
    ])("saves only safe text for %s", async (error, saved) => {
        await finalizeSongDownloadFailure(bullJob(), error);
        expect(mockUpdateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
                id: "song-1",
                status: { in: ["pending", "processing"] },
            }),
            data: {
                status: "failed",
                error: saved,
                completedAt: expect.any(Date),
                metadata: { ...metadata, statusText: "Failed" },
            },
        });
    });

    it("leaves a finished row alone", async () => {
        stored = null;
        await finalizeSongDownloadFailure(bullJob(), new Error("late"));
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });
});
