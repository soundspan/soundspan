import { withTimeout, withinBudget, BudgetExpiredError } from "../withTimeout";

describe("withinBudget", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    it.each([0, -1, NaN, Infinity, 2_147_483_648])(
        "skips work when the remaining budget is %p ms",
        async (remaining) => {
            const load = jest.fn(async () => 1);
            await expect(
                withinBudget(load, Date.now() + remaining),
            ).rejects.toBeInstanceOf(BudgetExpiredError);
            expect(load).not.toHaveBeenCalled();
            expect(jest.getTimerCount()).toBe(0);
        },
    );

    it("preserves empty results and distinct provider failures without retaining timers", async () => {
        const deadline = Date.now() + 100;
        await expect(
            withinBudget(async () => undefined, deadline),
        ).resolves.toBeUndefined();
        const failure = new Error("offline");
        await expect(
            withinBudget(async () => {
                throw failure;
            }, deadline),
        ).rejects.toBe(failure);
        await expect(
            withinBudget(() => {
                throw failure;
            }, deadline),
        ).rejects.toBe(failure);
        expect(jest.getTimerCount()).toBe(0);
    });

    it.each(["resolve", "reject"])(
        "observes a late %s after the smaller cache allowance",
        async (kind) => {
            let finish!: () => void;
            const task = new Promise<number>((resolve, reject) => {
                finish = () =>
                    kind === "resolve"
                        ? resolve(42)
                        : reject(new Error("late"));
            });
            const pending = withinBudget(() => task, Date.now() + 1_000, 250);
            let ended = false;
            const result = pending.catch((error: unknown) => {
                ended = true;
                return error;
            });
            await jest.advanceTimersByTimeAsync(249);
            expect(ended).toBe(false);
            await jest.advanceTimersByTimeAsync(1);
            expect(ended).toBe(true);
            await expect(result).resolves.toBeInstanceOf(BudgetExpiredError);
            finish();
            await jest.advanceTimersByTimeAsync(0);
            expect(jest.getTimerCount()).toBe(0);
        },
    );

    it("charges synchronous startup against the deadline before the task yields", async () => {
        let finished = false;
        const task = withinBudget(() => {
            jest.advanceTimersByTime(80);
            return new Promise<never>(() => {});
        }, Date.now() + 100);
        const checked = task.catch((error: unknown) => {
            finished = true;
            return error;
        });
        await jest.advanceTimersByTimeAsync(20);
        expect(finished).toBe(true);
        await expect(checked).resolves.toBeInstanceOf(BudgetExpiredError);
        expect(jest.getTimerCount()).toBe(0);
    });

    it.each([100, 250])(
        "discards a late successful reply before the event loop runs the %p ms timer",
        async (budget) => {
            const now = Date.now();
            const task = withinBudget(
                async () => {
                    jest.setSystemTime(now + budget + 10);
                    return true;
                },
                now + 500,
                budget,
            );
            await expect(task).rejects.toBeInstanceOf(BudgetExpiredError);
            expect(jest.getTimerCount()).toBe(0);
        },
    );

    it("limits a cache operation to the remaining provider budget", async () => {
        const pending = withinBudget(
            () => new Promise<never>(() => {}),
            Date.now() + 8,
            250,
        );
        const checked = expect(pending).rejects.toThrow("Budget expired");
        await jest.advanceTimersByTimeAsync(8);
        await checked;
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe("withTimeout", () => {
    it("keeps a synchronous abort rejection separate from a dependency error", async () => {
        jest.useFakeTimers();
        const pending = withTimeout(
            (signal) =>
                new Promise<never>((_, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => reject(signal.reason),
                        { once: true },
                    );
                }),
            20,
            "sync-abort",
            { result: true, logger: { warn: jest.fn() } },
        );
        const checked = expect(pending).resolves.toEqual({
            ok: false,
            timedOut: true,
        });
        await jest.advanceTimersByTimeAsync(20);
        await checked;
        expect(jest.getTimerCount()).toBe(0);
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    it("aborts timed-out work, awaits settlement, and returns a timeout result", async () => {
        jest.useFakeTimers();
        const events: string[] = [];
        const operation = jest.fn(
            (signal: AbortSignal) =>
                new Promise<string>((_resolve, reject) => {
                    signal.addEventListener("abort", () => {
                        events.push("aborted");
                        queueMicrotask(() => {
                            events.push("settled");
                            reject(signal.reason);
                        });
                    });
                }),
        );

        const pending = withTimeout(operation, 100, "bounded-operation", {
            result: true,
            logger: { warn: jest.fn() },
        });
        await jest.advanceTimersByTimeAsync(100);

        await expect(pending).resolves.toEqual({ ok: false, timedOut: true });
        expect(operation).toHaveBeenCalledTimes(1);
        expect(operation.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
        expect(events).toEqual(["aborted", "settled"]);
    });

    it("returns a successful discriminated result before the deadline", async () => {
        await expect(
            withTimeout(
                async (signal) => {
                    expect(signal.aborted).toBe(false);
                    return 42;
                },
                1_000,
                "quick-operation",
                {
                    result: true,
                    logger: { warn: jest.fn() },
                },
            ),
        ).resolves.toEqual({ ok: true, value: 42 });
    });

    it("stops waiting when aborted work never settles", async () => {
        jest.useFakeTimers();
        const timeoutLogger = { warn: jest.fn() };
        const pending = withTimeout(
            () => new Promise<string>(() => undefined),
            100,
            "never-settling-operation",
            { result: true, logger: timeoutLogger },
        );

        await jest.advanceTimersByTimeAsync(100);
        let completed = false;
        void pending.then(() => {
            completed = true;
        });
        await jest.advanceTimersByTimeAsync(29_999);
        expect(completed).toBe(false);

        await jest.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({ ok: false, timedOut: true });
        expect(timeoutLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "Aborted operation did not settle within 30000ms",
            ),
        );
    });

    it("keeps the legacy undefined-on-timeout contract", async () => {
        jest.useFakeTimers();
        const pending = withTimeout(
            () => new Promise<string>(() => undefined),
            50,
            "legacy-operation",
            { warn: jest.fn() },
        );

        await jest.advanceTimersByTimeAsync(50);
        await expect(pending).resolves.toBeUndefined();
    });
});
