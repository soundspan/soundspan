const mockConnect = jest.fn();
const mockDisconnect = jest.fn();
const mockWarn = jest.fn();

jest.mock("../db", () => ({
    prisma: {
        $connect: mockConnect,
        $disconnect: mockDisconnect,
    },
}));

jest.mock("../logger", () => ({
    logger: { child: () => ({ warn: mockWarn }) },
}));

import { Prisma } from "@prisma/client";
import { withPrismaRetry } from "../prismaRetry";

describe("withPrismaRetry", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockConnect.mockResolvedValue(undefined);
        mockDisconnect.mockResolvedValue(undefined);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it.each([0, -1, 1.5, 4, Number.NaN, Number.POSITIVE_INFINITY])(
        "rejects invalid attempt counts before the operation (%s)",
        async (attempts) => {
            const op = jest.fn().mockResolvedValue("ok");
            await expect(
                withPrismaRetry("read", op, { attempts }),
            ).rejects.toThrow(RangeError);
            expect(op).not.toHaveBeenCalled();
        },
    );

    it.each([
        { baseDelayMs: 0 },
        { baseDelayMs: Number.POSITIVE_INFINITY },
        { p2037DelayMs: -5 },
        { baseDelayMs: 2 ** 30 },
    ])("rejects invalid delays before the operation", async (options) => {
        const op = jest.fn().mockResolvedValue("ok");
        await expect(withPrismaRetry("read", op, options)).rejects.toThrow(
            RangeError,
        );
        expect(op).not.toHaveBeenCalled();
    });

    it.each(["AbortError", "PrismaClientValidationError"])(
        "keeps %s terminal even with connection-like text",
        async (name) => {
            jest.useFakeTimers();
            const problem = Object.assign(new Error("Connection reset"), {
                name,
            });
            const op = jest
                .fn()
                .mockRejectedValueOnce(problem)
                .mockResolvedValueOnce("unexpected");
            const result = Promise.allSettled([withPrismaRetry("read", op)]);
            await jest.advanceTimersByTimeAsync(1000);
            expect((await result)[0]).toEqual({
                status: "rejected",
                reason: problem,
            });
            expect(mockConnect).not.toHaveBeenCalled();
            expect(op).toHaveBeenCalledTimes(1);
        },
    );

    it("lets strict callers retry only engine messages on unknown request errors", async () => {
        jest.useFakeTimers();
        const problem = new Prisma.PrismaClientUnknownRequestError(
            "Connection reset",
            { clientVersion: "test" },
        );
        const op = jest
            .fn()
            .mockRejectedValueOnce(problem)
            .mockResolvedValue("ok");
        const result = Promise.allSettled([
            withPrismaRetry("strict", op, { unknownRequest: "engine-only" }),
        ]);
        await jest.advanceTimersByTimeAsync(250);
        expect((await result)[0]).toEqual({
            status: "rejected",
            reason: problem,
        });
        expect(mockConnect).not.toHaveBeenCalled();
        op.mockRejectedValueOnce(problem);
        const fallback = withPrismaRetry("default", op);
        await jest.advanceTimersByTimeAsync(250);
        await expect(fallback).resolves.toBe("ok");
    });

    it("observes reconnect failures without disclosing details or changing the retry budget", async () => {
        jest.useFakeTimers();
        const failure = new Error("private-test-marker");
        const busy = new Prisma.PrismaClientKnownRequestError("busy", {
            code: "P2037",
            clientVersion: "test",
        });
        mockConnect.mockRejectedValueOnce(failure);
        mockDisconnect.mockRejectedValueOnce(failure);
        const op = jest
            .fn()
            .mockRejectedValueOnce(busy)
            .mockResolvedValue("ok");
        const result = withPrismaRetry("read", op, {
            disconnectOnP2037: true,
            attempts: 2,
        });
        await jest.advanceTimersByTimeAsync(250);
        await expect(result).resolves.toBe("ok");
        expect(mockWarn).toHaveBeenCalledTimes(3);
        expect(mockWarn).toHaveBeenCalledWith("Prisma reconnect step failed", {
            step: "disconnect",
        });
        expect(mockWarn).toHaveBeenCalledWith("Prisma reconnect step failed", {
            step: "connect",
        });
        expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(
            "private-test-marker",
        );
    });

    it("skips work when already cancelled", async () => {
        const controller = new AbortController();
        const error = new Error("draining");
        controller.abort(error);
        const op = jest.fn().mockResolvedValue("ok");
        await expect(
            withPrismaRetry("read", op, { signal: controller.signal }),
        ).rejects.toBe(error);
        expect(op).not.toHaveBeenCalled();
    });

    it("aborts a retry delay without leaving a timer or retrying", async () => {
        jest.useFakeTimers();
        const controller = new AbortController();
        const error = new Error("draining");
        const op = jest
            .fn()
            .mockRejectedValueOnce(new Error("Connection reset"))
            .mockResolvedValue("ok");
        const result = Promise.allSettled([
            withPrismaRetry("read", op, { signal: controller.signal }),
        ]);
        await jest.advanceTimersByTimeAsync(1);
        expect(jest.getTimerCount()).toBe(1);
        controller.abort(error);
        expect(jest.getTimerCount()).toBe(0);
        expect((await result)[0]).toEqual({
            status: "rejected",
            reason: error,
        });
        expect(op).toHaveBeenCalledTimes(1);
    });

    it("does not start another connection step after cancellation during disconnect", async () => {
        jest.useFakeTimers();
        const controller = new AbortController();
        const error = new Error("draining");
        const busy = new Prisma.PrismaClientKnownRequestError("busy", {
            code: "P2037",
            clientVersion: "test",
        });
        mockDisconnect.mockImplementationOnce(async () =>
            controller.abort(error),
        );
        const op = jest
            .fn()
            .mockRejectedValueOnce(busy)
            .mockResolvedValueOnce("unexpected");
        const result = Promise.allSettled([
            withPrismaRetry("read", op, {
                signal: controller.signal,
                disconnectOnP2037: true,
            }),
        ]);
        await jest.advanceTimersByTimeAsync(1000);
        expect((await result)[0]).toEqual({
            status: "rejected",
            reason: error,
        });
        expect(mockConnect).not.toHaveBeenCalled();
        expect(op).toHaveBeenCalledTimes(1);
    });

    it("retries transient failures with the configured bounded delay", async () => {
        jest.useFakeTimers();
        const operation = jest
            .fn()
            .mockRejectedValueOnce(
                new Error("Connection reset: private connection details"),
            )
            .mockResolvedValueOnce("ok");

        const result = withPrismaRetry("test.read", operation, {
            baseDelayMs: 5,
        });
        await jest.advanceTimersByTimeAsync(5);

        await expect(result).resolves.toBe("ok");
        expect(operation).toHaveBeenCalledTimes(2);
        expect(mockWarn).toHaveBeenCalledWith(
            expect.stringContaining("test.read failed (attempt 1/3), retrying"),
            { code: "transient" },
        );
        expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(
            "private connection details",
        );
        expect(mockConnect).toHaveBeenCalledTimes(1);
        expect(operation.mock.invocationCallOrder[0]).toBeLessThan(
            mockConnect.mock.invocationCallOrder[0],
        );
        expect(mockConnect.mock.invocationCallOrder[0]).toBeLessThan(
            operation.mock.invocationCallOrder[1],
        );
        jest.useRealTimers();
    });

    it("preserves P2037 disconnect and longer backoff semantics", async () => {
        jest.useFakeTimers();
        const operation = jest
            .fn()
            .mockRejectedValueOnce(
                new Prisma.PrismaClientKnownRequestError("busy", {
                    code: "P2037",
                    clientVersion: "test",
                }),
            )
            .mockResolvedValueOnce("ok");

        const result = withPrismaRetry("test.enrichment", operation, {
            baseDelayMs: 5,
            disconnectOnP2037: true,
            p2037DelayMs: 20,
        });
        await jest.advanceTimersByTimeAsync(20);

        await expect(result).resolves.toBe("ok");
        expect(mockDisconnect).toHaveBeenCalledTimes(1);
        expect(mockWarn).toHaveBeenCalledWith(
            expect.stringContaining("test.enrichment"),
            { code: "P2037" },
        );
        expect(mockConnect).toHaveBeenCalledTimes(1);
        jest.useRealTimers();
    });

    it("does not reconnect after an operation reports an abort code", async () => {
        jest.useFakeTimers();
        const problem = Object.assign(new Error("Connection reset"), {
            code: "ABORT_ERR",
        });
        const op = jest
            .fn()
            .mockRejectedValueOnce(problem)
            .mockResolvedValue("unexpected");
        const result = Promise.allSettled([withPrismaRetry("read", op)]);
        await jest.advanceTimersByTimeAsync(250);
        expect((await result)[0]).toEqual({
            status: "rejected",
            reason: problem,
        });
        expect(mockConnect).not.toHaveBeenCalled();
    });

    it("removes the abort listener after successful retry and preserves a settled operation", async () => {
        jest.useFakeTimers();
        const controller = new AbortController();
        const removed = jest.spyOn(controller.signal, "removeEventListener");
        const op = jest
            .fn()
            .mockRejectedValueOnce(new Error("Connection reset"))
            .mockImplementationOnce(async () => {
                controller.abort();
                return "done";
            });
        const result = withPrismaRetry("read", op, {
            signal: controller.signal,
        });
        await jest.advanceTimersByTimeAsync(250);
        await expect(result).resolves.toBe("done");
        expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
        expect(jest.getTimerCount()).toBe(0);
    });

    it("does not retry permanent failures", async () => {
        const error = new Error("invalid query");
        await expect(
            withPrismaRetry("test.write", async () => Promise.reject(error)),
        ).rejects.toBe(error);
        expect(mockConnect).not.toHaveBeenCalled();
    });
});
