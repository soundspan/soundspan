const mockAdd = jest.fn();
jest.mock("../../workers/queues", () => ({ scanQueue: { add: mockAdd } }));

import { requestLibraryFileScan } from "../libraryFileScan";

describe("requestLibraryFileScan", () => {
    beforeEach(() => mockAdd.mockReset().mockResolvedValue({}));

    it("queues one scan of only the given files", async () => {
        await requestLibraryFileScan(
            "user-1",
            ["A/B/01. Song.flac", "A/B/01. Song.flac"],
            "song-download",
        );

        expect(mockAdd).toHaveBeenCalledTimes(1);
        expect(mockAdd).toHaveBeenCalledWith(
            "scan",
            {
                userId: "user-1",
                source: "song-download",
                paths: ["A/B/01. Song.flac"],
            },
            expect.objectContaining({ attempts: 3 }),
        );
    });

    it("carries the intent to file songs in the library", async () => {
        await requestLibraryFileScan(null, ["a.flac"], "song-download", {
            intoLibrary: true,
        });
        expect(mockAdd.mock.calls[0][1]).toMatchObject({ intoLibrary: true });
    });

    it("rejects an empty list instead of queuing a full scan", async () => {
        await expect(
            requestLibraryFileScan(null, [], "song-download"),
        ).rejects.toThrow();
        expect(mockAdd).not.toHaveBeenCalled();
    });
});
