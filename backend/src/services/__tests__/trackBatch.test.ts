import {
    MAX_SEARCH_WORKERS_CEILING,
    mapTrackSearches,
    mapWithConcurrency,
} from "../trackBatch";

function latch() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { release, promise };
}

describe("ordered track workers", () => {
    it.each([0, 1.5, 65, NaN, Infinity])(
        "rejects invalid search concurrency %s before admission",
        async (count) => {
            const worker = jest.fn();
            await expect(
                mapTrackSearches(
                    ["a"],
                    count,
                    worker,
                    new AbortController().signal,
                ),
            ).rejects.toThrow(RangeError);
            expect(worker).not.toHaveBeenCalled();
        },
    );

    it("accepts the search ceiling and reports it when exceeded", async () => {
        const signal = new AbortController().signal;
        const worker = async (item: string) => item;
        await expect(
            mapTrackSearches(["a"], MAX_SEARCH_WORKERS_CEILING, worker, signal),
        ).resolves.toEqual(["a"]);
        await expect(
            mapTrackSearches(
                ["a"],
                MAX_SEARCH_WORKERS_CEILING + 1,
                worker,
                signal,
            ),
        ).rejects.toThrow(
            `Search concurrency must be an integer from 1 to ${MAX_SEARCH_WORKERS_CEILING}`,
        );
    });

    it("honors a single search worker", async () => {
        const gate = latch();
        const worker = jest.fn(async (item: string) => {
            await gate.promise;
            return item;
        });
        const work = mapTrackSearches(
            ["a", "b"],
            1,
            worker,
            new AbortController().signal,
        );
        const started = worker.mock.calls.length;
        gate.release();
        await expect(work).resolves.toEqual(["a", "b"]);
        expect(started).toBe(1);
    });

    it("refuses missing runtime concurrency without returning an unfilled array", async () => {
        const worker = jest.fn();
        await expect(
            Reflect.apply(mapWithConcurrency, undefined, [
                ["a"],
                undefined,
                worker,
            ]),
        ).rejects.toBeInstanceOf(RangeError);
        expect(worker).not.toHaveBeenCalled();
    });

    it("reuses an available slot without waiting for the first item", async () => {
        const first = latch();
        const third = latch();
        const starts: number[] = [];
        const task = mapWithConcurrency(
            ["A", "B", "A"],
            2,
            async (value, index) => {
                starts.push(index);
                if (index === 0) await first.promise;
                if (index === 2) third.release();
                return value + index;
            },
        );
        try {
            await third.promise;
            expect(starts).toEqual([0, 1, 2]);
        } finally {
            first.release();
        }
        await expect(task).resolves.toEqual(["A0", "B1", "A2"]);
    });

    it("waits for admitted work and stops taking items on an unhandled worker error", async () => {
        const pending = latch();
        const error = new Error("failed");
        const starts: number[] = [];
        let finished = false;
        const task = mapWithConcurrency([0, 1, 2, 3], 2, async (value) => {
            starts.push(value);
            if (value === 1) throw error;
            await pending.promise;
            return value;
        });
        const outcome = task
            .then(
                () => null,
                (cause) => cause,
            )
            .finally(() => {
                finished = true;
            });
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(finished).toBe(false);
        } finally {
            pending.release();
        }
        await expect(outcome).resolves.toBe(error);
        expect(starts).toEqual([0, 1]);
    });

    it("refuses a cancelled batch, including one with no tracks", async () => {
        const reason = new Error("cancelled");
        const signal = AbortSignal.abort(reason);
        const worker = jest.fn();
        await expect(
            mapWithConcurrency([], 4, worker, { signal }),
        ).rejects.toBe(reason);
        await expect(
            mapWithConcurrency(["track"], 4, worker, { signal }),
        ).rejects.toBe(reason);
        expect(worker).not.toHaveBeenCalled();
    });

    it("observes cancellation during the last item and stops admission", async () => {
        const controller = new AbortController();
        const reason = new Error("cancelled");
        const worker = jest.fn(async () => {
            controller.abort(reason);
            return 1;
        });
        await expect(
            mapWithConcurrency([0, 1], 1, worker, {
                signal: controller.signal,
            }),
        ).rejects.toBe(reason);
        expect(worker).toHaveBeenCalledTimes(1);
        const last = new AbortController();
        await expect(
            mapWithConcurrency([0], 1, async () => last.abort(reason), {
                signal: last.signal,
            }),
        ).rejects.toBe(reason);
    });

    it("bounds allocated work and completes every position in the largest supported input", async () => {
        let active = 0,
            peak = 0,
            started = 0;
        const values = Array.from({ length: 100_000 }, (_, i) => i);
        const task = mapWithConcurrency(values, 10, async (value) => {
            started++;
            active++;
            peak = Math.max(peak, active);
            await Promise.resolve();
            active--;
            return value;
        });
        expect(started).toBe(10);
        const results = await task;
        expect({ peak, active, started }).toEqual({
            peak: 10,
            active: 0,
            started: 100_000,
        });
        expect(results.length).toBe(100_000);
        expect(results.every((v, i) => v === i)).toBe(true);
    });
});
