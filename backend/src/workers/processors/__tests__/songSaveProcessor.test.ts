const mockSave = jest.fn();
const mockRecord = jest.fn();
jest.mock("../../../services/songSave/saveDecision", () => ({
    saveFinishedPlay: mockSave,
}));
jest.mock("../../../metrics", () => ({ recordSongSaveDecision: mockRecord }));

import type { Job } from "bull";
import { OutdatedSidecarError } from "../../../services/download/outdatedSidecar";
import { processSongSave, settleSongSaveFailure } from "../songSaveProcessor";

const bullJob = () =>
    ({
        data: { playId: "play-1", provider: "youtube" },
        discard: jest.fn(),
    }) as unknown as Job<unknown> & { discard: jest.Mock };

beforeEach(() => jest.resetAllMocks());

describe("processSongSave", () => {
    it("counts the decision", async () => {
        mockSave.mockResolvedValueOnce({ provider: "tidal", outcome: "saved" });
        await processSongSave(bullJob());
        expect(mockSave).toHaveBeenCalledWith("play-1");
        expect(mockRecord).toHaveBeenCalledWith("tidal", "saved");
    });

    it("counts nothing for a play that is gone", async () => {
        mockSave.mockResolvedValueOnce(null);
        await processSongSave(bullJob());
        expect(mockRecord).not.toHaveBeenCalled();
    });

    it("retries a failure without storing its text next to the play", async () => {
        mockSave.mockRejectedValueOnce(
            Object.assign(new Error("Fake Empire for listener-1"), {
                response: { status: 502 },
            }),
        );
        const job = bullJob();
        await expect(processSongSave(job)).rejects.toMatchObject({
            message: "Song save decision failed",
            diagnostic: { httpStatus: 502 },
        });
        expect(job.discard).not.toHaveBeenCalled();
    });

    it("gives up at once on an outdated sidecar", async () => {
        mockSave.mockRejectedValueOnce(
            new OutdatedSidecarError("YouTube Music"),
        );
        const job = bullJob();
        await expect(processSongSave(job)).rejects.toThrow(
            "The YouTube Music sidecar needs an update",
        );
        expect(job.discard).toHaveBeenCalledTimes(1);
    });
});

describe("settleSongSaveFailure", () => {
    it.each([
        [false, []],
        [true, [["youtube", "error"]]],
    ])("with exhausted %p counts %j", async (exhausted, counted) => {
        await settleSongSaveFailure(bullJob(), new Error("x"), exhausted);
        expect(mockRecord.mock.calls).toEqual(counted);
    });
});
