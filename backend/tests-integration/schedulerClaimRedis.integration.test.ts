import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { isolatedRedisClient } from "./isolatedRedis";

const url = process.env.INTEGRATION_REDIS_URL;
const withRedis = url ? describe : describe.skip;
const key = "test:scheduler:" + randomUUID();
const ttlMs = 30_000;
const label = "test cycle";

describe("isolated Redis fixture", () => {
    it.each([
        undefined,
        "invalid",
        "redis://127.0.0.1",
        "redis://127.0.0.1/0",
        "file:///1",
        "redis://127.0.0.1/1?db=0",
        "redis://127.0.0.1/2#3",
    ])("rejects ambiguous fixture URLs before connecting", (value) => {
        const connect = jest
            .spyOn(Redis.prototype, "connect")
            .mockResolvedValue();
        try {
            expect(() => isolatedRedisClient(value)).toThrow(
                /^Integration tests require/,
            );
            expect(connect).not.toHaveBeenCalled();
        } finally {
            connect.mockRestore();
        }
    });
});

withRedis("scheduler ownership on Redis", () => {
    let observer: Redis;
    let client: Redis;
    let scheduler: typeof import("../src/utils/schedulerClaim");

    beforeAll(async () => {
        observer = isolatedRedisClient(url);
        client = isolatedRedisClient(url);
        jest.doMock("../src/utils/ioredis", () => ({
            createIORedisClient: () => client,
        }));
        scheduler = await import("../src/utils/schedulerClaim");
    });
    afterEach(async () => {
        await observer.del(key);
    });
    afterAll(async () => {
        try {
            if (scheduler) await scheduler.shutdownSchedulerClaimRedis();
        } finally {
            client?.disconnect();
            observer?.disconnect();
        }
    });

    it("skips another owner's work without extending or deleting its lease", async () => {
        await observer.set(key, "concurrent-owner", "EX", 10);
        const work = jest.fn();
        await expect(
            scheduler.runWithSchedulerClaim(key, ttlMs, label, work),
        ).resolves.toEqual({ acquired: false });
        expect(work).not.toHaveBeenCalled();
        expect(await observer.get(key)).toBe("concurrent-owner");
        const remaining = await observer.pttl(key);
        expect(remaining).toBeGreaterThan(0);
        expect(remaining).toBeLessThanOrEqual(10_000);
    });

    it.each([true, false])(
        "cleans up a pending shutdown claim only if retained %s",
        async (retained) => {
            const previous = client;
            client = isolatedRedisClient(url);
            try {
                await jest.isolateModulesAsync(async () => {
                    const owner = await import("../src/utils/schedulerClaim");
                    let close: Promise<void> | undefined;
                    jest.spyOn(client, "set").mockImplementationOnce(
                        async (...args: unknown[]) => {
                            await observer.set(
                                key,
                                retained ? String(args[1]) : "replacement",
                                "EX",
                                10,
                            );
                            close = owner.shutdownSchedulerClaimRedis();
                            return "OK" as const;
                        },
                    );
                    const work = jest.fn();
                    const result = await owner.runWithSchedulerClaim(
                        key,
                        ttlMs,
                        label,
                        work,
                    );
                    expect(close).toBeDefined();
                    await close;
                    expect(result.acquired).toBe(false);
                    expect(work).not.toHaveBeenCalled();
                    const stored = await observer.get(key);
                    expect(stored === (retained ? null : "replacement")).toBe(
                        true,
                    );
                });
            } finally {
                client.disconnect();
                client = previous;
            }
        },
    );

    it("acquires an expiring key and releases it after a thrown operation", async () => {
        const problem = new Error("test work failed");
        const run = scheduler.runWithSchedulerClaim(
            key,
            ttlMs,
            label,
            async (owner) => {
                expect(await observer.get(key)).toBe(owner);
                const remaining = await observer.pttl(key);
                expect(remaining).toBeGreaterThan(0);
                expect(remaining).toBeLessThanOrEqual(ttlMs);
                throw problem;
            },
        );
        await expect(run).rejects.toBe(problem);
        expect(await observer.get(key)).toBeNull();
    });

    it("rejects stale renewal and deletion after the key changes owners", async () => {
        const token = await scheduler.acquireSchedulerClaim(key, ttlMs, label);
        if (!token) throw new Error("test claim missing");
        expect(
            await scheduler.extendSchedulerClaim(key, token, ttlMs * 2),
        ).toBe(true);
        expect(await observer.pttl(key)).toBeGreaterThan(ttlMs);
        await observer.set(key, "replacement", "EX", 15);
        expect(await scheduler.extendSchedulerClaim(key, token, ttlMs)).toBe(
            false,
        );
        expect(
            await scheduler.compareAndDeleteSchedulerClaim(key, token, label),
        ).toBe(false);
        expect(await observer.get(key)).toBe("replacement");
    });

    it.each([true, false])(
        "checks ownership when a SET reply is lost, retained %s",
        async (retained) => {
            const failed = client;
            const set = jest.spyOn(failed, "set");
            set.mockImplementationOnce(async (...args: unknown[]) => {
                await observer.set(
                    key,
                    retained ? String(args[1]) : "another",
                    "EX",
                    10,
                );
                client = isolatedRedisClient(url);
                throw new Error("Connection is closed");
            });
            try {
                const owner = await scheduler.acquireSchedulerClaim(
                    key,
                    ttlMs,
                    label,
                );
                expect(Boolean(owner)).toBe(retained);
                const value = await observer.get(key);
                expect(value === (retained ? owner : "another")).toBe(true);
                const left = await observer.pttl(key);
                expect(left).toBeGreaterThan(0);
                expect(left > 10_000).toBe(retained);
            } finally {
                set.mockRestore();
                if (failed !== client) failed.disconnect();
            }
        },
    );
});
