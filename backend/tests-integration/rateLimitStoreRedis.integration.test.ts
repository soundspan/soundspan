import { randomUUID } from "node:crypto";
import type { Options } from "express-rate-limit";
import type Redis from "ioredis";
import { createRedisRateLimitOptions } from "../src/middleware/rateLimitStore";
import { isolatedRedisClient } from "./isolatedRedis";

const url = process.env.INTEGRATION_REDIS_URL;
const withRedis = url ? describe : describe.skip;
const WINDOW_MS = 60_000;

withRedis("rate-limit counters on Redis", () => {
    let redis: Redis;
    const namespace = `test:rate-limit:${randomUUID()}:`;
    const storedKey = `${namespace}rl:auth:client-1`;

    function createStore() {
        const { store } = createRedisRateLimitOptions("auth", {
            client: {
                isReady: true,
                sendCommand: ([command, script, count, key, ...args]) =>
                    redis.call(
                        command!,
                        script!,
                        count!,
                        `${namespace}${key}`,
                        ...args,
                    ),
            },
        });
        store.init?.({ windowMs: WINDOW_MS, limit: 2 } as Options);
        return store;
    }

    beforeAll(() => {
        redis = isolatedRedisClient(url);
    });
    afterEach(async () => {
        await redis.del(storedKey);
    });
    afterAll(() => {
        redis.disconnect();
    });

    it("reads a counter without counting a hit or extending the window", async () => {
        const store = createStore();
        await expect(store.get("client-1")).resolves.toBeUndefined();
        await store.increment("client-1");
        await store.increment("client-1");
        await redis.pexpire(storedKey, WINDOW_MS / 2);

        await store.get("client-1");
        const counter = await store.get("client-1");

        expect(counter?.totalHits).toBe(2);
        const remainingMs = counter!.resetTime!.getTime() - Date.now();
        expect(remainingMs).toBeGreaterThan(0);
        expect(remainingMs).toBeLessThanOrEqual(WINDOW_MS / 2);
        await expect(redis.exists(storedKey)).resolves.toBe(1);
    });

    it("ignores a counter that has no window, as the next hit does", async () => {
        const store = createStore();
        await redis.set(storedKey, 5);

        await expect(store.get("client-1")).resolves.toBeUndefined();
        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
    });
});
