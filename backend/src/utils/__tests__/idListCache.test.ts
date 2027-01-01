import { IdListCache } from "../idListCache";

const limits = { ttlMs: 1_000, maxEntries: 2, maxIds: 5, maxRunning: 2 };

/** A computation that counts its runs. */
const computes = (...ids: string[]) => jest.fn(async () => ids);

describe("IdListCache", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("computes a key once until the list expires", async () => {
        const cache = new IdListCache(limits);
        const compute = computes("a", "b");

        await cache.read("rock", compute);
        jest.advanceTimersByTime(999);
        expect(await cache.read("rock", compute)).toEqual(["a", "b"]);
        expect(compute).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(1);
        await cache.read("rock", compute);
        expect(compute).toHaveBeenCalledTimes(2);
    });

    it("shares one computation between simultaneous reads of a key", async () => {
        const cache = new IdListCache(limits);
        const rock = computes("a");
        const jazz = computes("b");

        const lists = await Promise.all([
            cache.read("rock", rock),
            cache.read("jazz", jazz),
            cache.read("rock", rock),
        ]);

        expect(lists).toEqual([["a"], ["b"], ["a"]]);
        expect(rock).toHaveBeenCalledTimes(1);
        expect(jazz).toHaveBeenCalledTimes(1);
    });

    it("runs a limited number of computations, also after a failure", async () => {
        const cache = new IdListCache(limits);
        let running = 0;
        let most = 0;
        const compute = async (key: string) => {
            running += 1;
            most = Math.max(most, running);
            await Promise.resolve();
            running -= 1;
            if (key === "1") throw new Error("read failed");
            return [key];
        };

        const results = await Promise.allSettled(
            ["1", "2", "3", "4", "5"].map((key) =>
                cache.read(key, () => compute(key)),
            ),
        );

        expect(most).toBe(2);
        expect(results.map(({ status }) => status)).toEqual([
            "rejected",
            ...Array<string>(4).fill("fulfilled"),
        ]);
    });

    it("does not keep a failed computation", async () => {
        const cache = new IdListCache(limits);
        const compute = computes("a");
        compute.mockRejectedValueOnce(new Error("read failed"));

        await expect(cache.read("rock", compute)).rejects.toThrow(
            "read failed",
        );
        expect(await cache.read("rock", compute)).toEqual(["a"]);
    });

    it("drops the oldest list at the entry limit", async () => {
        const cache = new IdListCache(limits);
        const [first, second, third] = [computes(), computes(), computes()];
        await cache.read("1", first);
        await cache.read("2", second);
        await cache.read("3", third);

        await cache.read("2", second);
        await cache.read("3", third);
        expect(second).toHaveBeenCalledTimes(1);
        expect(third).toHaveBeenCalledTimes(1);
        await cache.read("1", first);
        expect(first).toHaveBeenCalledTimes(2);
    });

    it("keeps no more ids than the limit in all lists together", async () => {
        const cache = new IdListCache(limits);
        const three = computes("a", "b", "c");
        const two = computes("d", "e");
        const four = computes("f", "g", "h", "i");
        await cache.read("three", three);
        await cache.read("two", two);
        await cache.read("two", two);
        await cache.read("three", three);
        expect(three).toHaveBeenCalledTimes(1);

        await cache.read("four", four);
        await cache.read("four", four);
        expect(four).toHaveBeenCalledTimes(1);
        await cache.read("two", two);
        await cache.read("three", three);
        expect(two).toHaveBeenCalledTimes(2);
        expect(three).toHaveBeenCalledTimes(2);
    });

    it("returns a list above the limit without keeping it", async () => {
        const cache = new IdListCache(limits);
        const small = computes("a");
        const large = computes("1", "2", "3", "4", "5", "6");
        await cache.read("small", small);

        expect(await cache.read("large", large)).toHaveLength(6);
        await cache.read("large", large);
        expect(large).toHaveBeenCalledTimes(2);
        await cache.read("small", small);
        expect(small).toHaveBeenCalledTimes(1);
    });
});
