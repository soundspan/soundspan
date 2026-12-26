jest.mock("../../../utils/redis", () => ({ redisClient: {} }));

import { withinPageTime } from "../sources";

describe("withinPageTime", () => {
    afterEach(() => jest.useRealTimers());

    it("passes an answer on that comes in time", async () => {
        await expect(withinPageTime(async () => ["a"])).resolves.toEqual(["a"]);
    });

    it("does not hold up a page for longer than four seconds", async () => {
        jest.useFakeTimers();
        const answer = withinPageTime(() => new Promise<string[]>(() => {}));
        await jest.advanceTimersByTimeAsync(4000);
        await expect(answer).resolves.toEqual([]);
    });

    it("shows nothing after a failure", async () => {
        await expect(
            withinPageTime(() => Promise.reject(new Error("down"))),
        ).resolves.toEqual([]);
    });
});
