import { inspect } from "node:util";

const key = "testscheduler";
const operation = "test cycle";
const marker = "synthetic-private-marker";

function redisClient() {
    return {
        set: jest.fn().mockResolvedValue("OK"),
        eval: jest.fn().mockResolvedValue(1),
        quit: jest.fn().mockResolvedValue("OK"),
        disconnect: jest.fn(),
    };
}

async function fixture() {
    const original = redisClient();
    const replacement = redisClient();
    const create = jest
        .fn()
        .mockReturnValueOnce(original)
        .mockReturnValueOnce(replacement)
        .mockReturnValue(redisClient());
    const logger = {
        child: jest.fn().mockReturnThis(),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    };
    jest.doMock("../logger", () => ({ logger }));
    jest.doMock("../ioredis", () => ({ createIORedisClient: create }));
    jest.doMock("../../config", () => ({ config: { underJest: true } }));
    const claims = await import("../schedulerClaim");
    const acquire = () => claims.acquireSchedulerClaim(key, 30_000, operation);
    return { original, replacement, create, logger, claims, acquire };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
    jest.useRealTimers();
    jest.resetModules();
    jest.clearAllMocks();
});

describe("scheduler connection recovery", () => {
    it.each(["", "  "])(
        "rejects an empty claim identifier or owner",
        async (value) => {
            const { claims, original } = await fixture();
            await expect(
                claims.acquireSchedulerClaim(value, 30_000, operation),
            ).rejects.toThrow("Invalid scheduler claim");
            await expect(
                claims.extendSchedulerClaim(key, value, 30_000),
            ).rejects.toThrow("Invalid scheduler claim");
            await expect(
                claims.compareAndDeleteSchedulerClaim(key, value, operation),
            ).rejects.toThrow("Invalid scheduler claim");
            expect(original.set).not.toHaveBeenCalled();
            expect(original.eval).not.toHaveBeenCalled();
        },
    );
    it("lets the scheduler own bounded retries", async () => {
        const { create } = await fixture();
        expect(create).toHaveBeenCalledWith(
            "worker-scheduler-locks",
            expect.objectContaining({
                autoResendUnfulfilledCommands: false,
                maxRetriesPerRequest: 0,
                commandTimeout: 10_000,
            }),
        );
    });

    it("shares the new socket across concurrent failures of the retired client", async () => {
        const { original, replacement, create, acquire } = await fixture();
        original.set.mockRejectedValue(new Error("Connection is closed"));
        const first = acquire();
        const second = acquire();
        await jest.advanceTimersByTimeAsync(250);
        const owners = await Promise.all([first, second]);
        expect(owners.every(Boolean)).toBe(true);
        expect(create).toHaveBeenCalledTimes(2);
        expect(original.disconnect).toHaveBeenCalledTimes(1);
        expect(replacement.disconnect).not.toHaveBeenCalled();
        expect(replacement.set).toHaveBeenCalledTimes(2);
    });

    it.each([
        new Error("Command timed out"),
        Object.assign(new Error("failed"), {
            name: "MaxRetriesPerRequestError",
        }),
        "Connection is in closing state",
        "ECONNRESET",
        "ETIMEDOUT",
        "EPIPE",
    ])("recovers a lost command reply", async (error) => {
        const { original, replacement, acquire } = await fixture();
        original.set.mockRejectedValueOnce(error);
        const result = acquire().catch(() => null);
        await jest.advanceTimersByTimeAsync(250);
        expect(Boolean(await result)).toBe(true);
        expect(replacement.set).toHaveBeenCalledTimes(1);
    });

    it.each(["AbortError", "ReplyError"])(
        "keeps %s terminal even with a socket-like message",
        async (name) => {
            const { original, create, acquire } = await fixture();
            original.set.mockRejectedValueOnce(
                Object.assign(new Error("Connection is closed"), { name }),
            );
            const result = acquire().then(
                () => true,
                () => false,
            );
            await jest.advanceTimersByTimeAsync(1_000);
            expect(await result).toBe(false);
            expect(create).toHaveBeenCalledTimes(1);
        },
    );

    it("does not log or expose command inputs on recovery or terminal failure", async () => {
        const { original, replacement, acquire, logger, claims } =
            await fixture();
        original.set.mockRejectedValueOnce(
            new Error("Connection is closed " + marker),
        );
        replacement.set.mockRejectedValue(new Error(marker));
        replacement.eval.mockRejectedValue(new Error(marker));
        const result = acquire().catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(250);
        const failure = await result;
        await claims.runWithSchedulerClaim(key, 30_000, operation, jest.fn());
        await claims.releaseSchedulerClaim(key, marker, operation);
        expect(failure).toBeInstanceOf(Error);
        expect(inspect(failure).includes(marker)).toBe(false);
        expect(inspect(logger.warn.mock.calls).includes(marker)).toBe(false);
        expect(inspect(logger.error.mock.calls).includes(marker)).toBe(false);
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it.each([0, 1])(
        "renews only an owned lease after an ambiguous acquisition, owner match %s",
        async (owned) => {
            const { original, replacement, acquire } = await fixture();
            original.set.mockRejectedValueOnce(
                new Error("Connection is closed"),
            );
            replacement.set.mockResolvedValueOnce(null);
            replacement.eval.mockResolvedValueOnce(owned);
            const result = acquire();
            await jest.advanceTimersByTimeAsync(250);
            const token = original.set.mock.calls[0][1];
            expect((await result) === (owned ? token : null)).toBe(true);
            expect(replacement.eval).toHaveBeenCalledTimes(1);
            const [, count, lease, observed, ttl] =
                replacement.eval.mock.calls[0];
            expect([count, lease, observed === token, ttl]).toEqual([
                1,
                key,
                true,
                30_000,
            ]);
        },
    );

    it.each([0, -1, NaN, Infinity])(
        "rejects an invalid lease of %s milliseconds before submission",
        async (ttl) => {
            const { claims, original } = await fixture();
            await expect(
                claims.acquireSchedulerClaim(key, ttl, operation),
            ).rejects.toThrow(RangeError);
            await expect(
                claims.extendSchedulerClaim(key, "owner", ttl),
            ).rejects.toThrow(RangeError);
            expect(original.set).not.toHaveBeenCalled();
            expect(original.eval).not.toHaveBeenCalled();
        },
    );
});

describe("scheduler shutdown", () => {
    it.each([0, 1, 2])(
        "releases an unused claim at handoff step %s before quit",
        async (step) => {
            const { original, claims } = await fixture();
            const work = jest.fn();
            const result = claims.runWithSchedulerClaim(
                key,
                30_000,
                operation,
                work,
            );
            if (step > 0) await Promise.resolve();
            if (step > 1) await Promise.resolve();
            const close = claims.shutdownSchedulerClaimRedis();
            await jest.advanceTimersByTimeAsync(0);
            await close;
            expect(await result).toEqual({ acquired: false });
            expect(work).not.toHaveBeenCalled();
            expect(original.eval).toHaveBeenCalledTimes(1);
            expect(
                original.eval.mock.calls[0][3] ===
                    original.set.mock.calls[0][1],
            ).toBe(true);
            expect(original.eval.mock.invocationCallOrder[0]).toBeLessThan(
                original.quit.mock.invocationCallOrder[0],
            );
        },
    );

    it("drains a started callback through its owner-checked release", async () => {
        const { original, claims } = await fixture();
        let finish: (() => void) | undefined;
        const work = jest.fn(
            () =>
                new Promise<string>((resolve) => {
                    finish = () => resolve("finished");
                }),
        );
        const result = claims.runWithSchedulerClaim(
            key,
            30_000,
            operation,
            work,
        );
        await jest.advanceTimersByTimeAsync(0);
        if (!finish) throw new Error("Work did not start");
        const close = claims.shutdownSchedulerClaimRedis();
        await jest.advanceTimersByTimeAsync(1);
        const quitEarly = original.quit.mock.calls.length;
        finish();
        expect(await result).toEqual({ acquired: true, value: "finished" });
        await close;
        expect(quitEarly).toBe(0);
        expect(original.eval).toHaveBeenCalledTimes(1);
        expect(original.eval.mock.invocationCallOrder[0]).toBeLessThan(
            original.quit.mock.invocationCallOrder[0],
        );
    });

    it("bounds the drain without giving up an active owner's lease", async () => {
        const { original, claims, logger } = await fixture();
        let finish: (() => void) | undefined;
        const result = claims.runWithSchedulerClaim(
            key,
            30_000,
            operation,
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        await jest.advanceTimersByTimeAsync(0);
        if (!finish) throw new Error("Work did not start");
        const close = claims.shutdownSchedulerClaimRedis();
        await jest.advanceTimersByTimeAsync(10_000);
        await close;
        finish();
        await result;
        expect(original.eval).not.toHaveBeenCalled();
        expect(original.quit).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Scheduler claim drain"),
        );
    });

    it("closes once and denies subsequent work", async () => {
        const { original, claims } = await fixture();
        const work = jest.fn();
        await Promise.all([
            claims.shutdownSchedulerClaimRedis(),
            claims.shutdownSchedulerClaimRedis(),
        ]);
        await claims.runWithSchedulerClaim(key, 30_000, operation, work);
        expect(original.quit).toHaveBeenCalledTimes(1);
        expect(original.set).not.toHaveBeenCalled();
        expect(work).not.toHaveBeenCalled();
    });

    it("does not reopen a client after a pending command fails during shutdown", async () => {
        const { original, create, claims } = await fixture();
        let fail: ((reason: Error) => void) | undefined;
        original.set.mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                fail = reject;
            }),
        );
        const work = jest.fn();
        const result = claims.runWithSchedulerClaim(
            key,
            30_000,
            operation,
            work,
        );
        const close = claims.shutdownSchedulerClaimRedis();
        if (!fail) throw new Error("No pending claim");
        fail(new Error("Connection is closed"));
        await jest.advanceTimersByTimeAsync(1_000);
        await close;
        expect(await result).toEqual({ acquired: false });
        expect(create).toHaveBeenCalledTimes(1);
        expect(work).not.toHaveBeenCalled();
    });

    it("does not submit a retry after shutdown during backoff", async () => {
        const { original, replacement, claims } = await fixture();
        original.set.mockRejectedValueOnce(new Error("Connection is closed"));
        const work = jest.fn();
        const result = claims.runWithSchedulerClaim(
            key,
            30_000,
            operation,
            work,
        );
        await jest.advanceTimersByTimeAsync(1);
        const close = claims.shutdownSchedulerClaimRedis();
        await jest.advanceTimersByTimeAsync(250);
        await close;
        expect(await result).toEqual({ acquired: false });
        expect(replacement.set).not.toHaveBeenCalled();
        expect(work).not.toHaveBeenCalled();
    });

    it("does not begin work after receiving a late lease reply", async () => {
        const { original, claims } = await fixture();
        let finish: (() => void) | undefined;
        original.set.mockReturnValueOnce(
            new Promise((resolve) => {
                finish = () => resolve("OK");
            }),
        );
        const work = jest.fn();
        const result = claims.runWithSchedulerClaim(
            key,
            30_000,
            operation,
            work,
        );
        const close = claims.shutdownSchedulerClaimRedis();
        if (!finish) throw new Error("No pending claim");
        finish();
        expect(await result).toEqual({ acquired: false });
        await close;
        expect(original.eval).toHaveBeenCalledTimes(1);
        expect(original.eval.mock.invocationCallOrder[0]).toBeLessThan(
            original.quit.mock.invocationCallOrder[0],
        );
        expect(work).not.toHaveBeenCalled();
    });

    it.each(["reject", "stall"])(
        "forces disconnect on quit %s and keeps failure visible",
        async (mode) => {
            const { original, claims } = await fixture();
            if (mode === "stall")
                original.quit.mockReturnValueOnce(new Promise(() => undefined));
            else original.quit.mockRejectedValueOnce(new Error(marker));
            const result = claims
                .shutdownSchedulerClaimRedis()
                .catch((error: unknown) => error);
            await jest.advanceTimersByTimeAsync(10_000);
            expect(original.disconnect).toHaveBeenCalledTimes(1);
            expect(((await result) as Error).message).toBe(
                "Redis shutdown failed",
            );
            await expect(claims.shutdownSchedulerClaimRedis()).rejects.toThrow(
                "Redis shutdown failed",
            );
            expect(original.quit).toHaveBeenCalledTimes(1);
        },
    );
});
