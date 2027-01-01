const stored = new Map<string, string>();
const redis = {
    get: async (key: string) => stored.get(key) ?? null,
    set: async (key: string, value: string) => stored.set(key, value),
    del: async (key: string) => Number(stored.delete(key)),
};
const recheckTrackLinks = jest.fn();

jest.mock("../../utils/schedulerClaim", () => ({
    runSchedulerRedisCommand: (
        _name: string,
        _policy: string,
        run: (client: typeof redis) => unknown,
    ) => run(redis),
}));
jest.mock("../../services/trackLinkRecheck", () => ({ recheckTrackLinks }));

import { runTrackLinkRecheck } from "../trackLinkRecheckJob";

const KEY = "scheduler:cursor:track-link-recheck";

describe("runTrackLinkRecheck", () => {
    beforeEach(() => {
        stored.clear();
        recheckTrackLinks.mockReset();
    });

    it("continues where the last run stopped and starts over at the end", async () => {
        recheckTrackLinks.mockResolvedValueOnce({ nextCursor: "link-5" });
        await runTrackLinkRecheck();
        recheckTrackLinks.mockResolvedValueOnce({ nextCursor: null });
        await runTrackLinkRecheck();
        recheckTrackLinks.mockResolvedValueOnce({ nextCursor: null });
        await runTrackLinkRecheck();

        expect(recheckTrackLinks.mock.calls).toEqual([
            [{ startAfter: undefined }],
            [{ startAfter: "link-5" }],
            [{ startAfter: undefined }],
        ]);
    });

    it("keeps its position when a run fails", async () => {
        stored.set(KEY, "link-5");
        recheckTrackLinks.mockRejectedValueOnce(new Error("stopped"));

        await expect(runTrackLinkRecheck()).rejects.toThrow("stopped");
        expect(stored.get(KEY)).toBe("link-5");
    });

    it("starts over when the stored position is not an id", async () => {
        stored.set(KEY, "x".repeat(129));
        recheckTrackLinks.mockResolvedValueOnce({ nextCursor: null });

        await runTrackLinkRecheck();
        expect(recheckTrackLinks).toHaveBeenCalledWith({
            startAfter: undefined,
        });
    });
});
