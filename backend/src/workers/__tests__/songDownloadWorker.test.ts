import { EventEmitter } from "node:events";

const mockProcess = jest.fn();
const mockFinalize = jest.fn();
const mockRecordOutcome = jest.fn();
const mockQueue = Object.assign(new EventEmitter(), {
    process: jest.fn(),
    close: jest.fn(),
});
jest.mock("../queues", () => ({ songDownloadQueue: mockQueue }));
jest.mock("../processors/songDownloadProcessor", () => ({
    processSongDownload: mockProcess,
    finalizeSongDownloadFailure: mockFinalize,
}));
jest.mock("../../services/songDownload/songDownloadQueueService", () => ({
    recoverSongDownloads: jest.fn(),
}));
const mockSave = jest.fn();
const mockSettleSave = jest.fn();
jest.mock("../processors/songSaveProcessor", () => ({
    processSongSave: mockSave,
    settleSongSaveFailure: mockSettleSave,
}));
jest.mock("../../metrics", () => ({
    recordSongDownloadOutcome: mockRecordOutcome,
}));

import { startSongDownloadWorker } from "../songDownloadWorker";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function bullJob(name: string, state = "active") {
    return { id: "songdl:song-1", name, getState: async () => state };
}

describe("song download worker", () => {
    const record = jest.fn();
    let handle: (job: unknown) => Promise<void>;

    beforeAll(() => {
        startSongDownloadWorker(record);
        const [name, concurrency, processor] = mockQueue.process.mock.calls[0];
        // One wildcard processor keeps one song job per process for all names.
        expect(mockQueue.process).toHaveBeenCalledTimes(1);
        expect([name, concurrency]).toEqual(["*", 1]);
        handle = processor;
    });

    beforeEach(() => jest.clearAllMocks());

    it("runs a song download and counts its completion", async () => {
        const job = bullJob("song-download");
        await handle(job);
        mockQueue.emit("completed", job, undefined);
        expect(mockProcess).toHaveBeenCalledWith(job);
        expect(mockRecordOutcome).toHaveBeenCalledWith("completed");
        expect(record).toHaveBeenCalledWith("song-download", "completed", job);
    });

    it("runs a save decision on the same queue without counting a download", async () => {
        const job = bullJob("song-save", "failed");
        await handle(job);
        mockQueue.emit("completed", job, undefined);
        mockQueue.emit("stalled", job);
        const error = new Error("lookup failed");
        mockQueue.emit("failed", job, error);
        await settle();
        expect(mockSave).toHaveBeenCalledWith(job);
        expect(mockSettleSave).toHaveBeenCalledWith(job, error, true);
        expect(mockProcess).not.toHaveBeenCalled();
        expect(mockFinalize).not.toHaveBeenCalled();
        expect(mockRecordOutcome).not.toHaveBeenCalled();
    });

    it("fails a job name that this version does not know", async () => {
        await expect(handle(bullJob("later-kind"))).rejects.toThrow(
            "later-kind",
        );
        expect(mockProcess).not.toHaveBeenCalled();
    });

    it("keeps the row active while Bull still has an attempt", async () => {
        mockQueue.emit(
            "failed",
            bullJob("song-download", "delayed"),
            new Error("provider down"),
        );
        await settle();
        expect(mockRecordOutcome).toHaveBeenCalledWith("retried");
        expect(mockFinalize).not.toHaveBeenCalled();
    });

    it("finalizes the row after the last attempt", async () => {
        const job = bullJob("song-download", "failed");
        const error = new Error("provider down");
        mockQueue.emit("failed", job, error);
        await settle();
        expect(mockRecordOutcome).toHaveBeenCalledWith("failed");
        expect(mockFinalize).toHaveBeenCalledWith(job, error);
    });

    it("contains a failed finalization for the recovery sweep", async () => {
        mockFinalize.mockRejectedValueOnce(new Error("database unavailable"));
        mockQueue.emit(
            "failed",
            bullJob("song-download", "failed"),
            new Error(),
        );
        mockQueue.emit("failed", undefined, new Error("no job"));
        await settle();
        expect(mockFinalize).toHaveBeenCalledTimes(1);
    });
});
