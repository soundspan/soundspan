const mockRedis = { isReady: true, get: jest.fn(), setEx: jest.fn() };
jest.mock("../../../utils/redis", () => ({ redisClient: mockRedis }));

import { cached, withinPageTime } from "../sources";

describe("cached", () => {
    const load = async () => ["fresh"];
    beforeEach(() => {
        jest.resetAllMocks();
        mockRedis.isReady = true;
        mockRedis.setEx.mockResolvedValue("OK");
    });
    afterEach(() => jest.useRealTimers());

    it("serves a stored answer", async () => {
        mockRedis.get.mockResolvedValue('["stored"]');
        await expect(cached("k", 60, load)).resolves.toEqual(["stored"]);
    });

    it("does not touch Redis while it reconnects", async () => {
        mockRedis.isReady = false;
        await expect(cached("k", 60, load)).resolves.toEqual(["fresh"]);
        expect(mockRedis.get).not.toHaveBeenCalled();
        expect(mockRedis.setEx).not.toHaveBeenCalled();
    });

    it("does not wait for a Redis that hangs", async () => {
        jest.useFakeTimers();
        mockRedis.get.mockReturnValue(new Promise(() => {}));
        mockRedis.setEx.mockReturnValue(new Promise(() => {}));
        const answer = cached("k", 60, load);
        await jest.advanceTimersByTimeAsync(500);
        await expect(answer).resolves.toEqual(["fresh"]);
    });
});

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
