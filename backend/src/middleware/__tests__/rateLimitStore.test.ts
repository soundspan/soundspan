import express from "express";
import {
    rateLimit,
    type Options as ExpressRateLimitOptions,
    type Store,
} from "express-rate-limit";
import type { Logger } from "../../utils/logger";
import {
    createRedisRateLimitOptions,
    type RateLimitRedisClient,
} from "../rateLimitStore";

jest.mock("../../utils/redis", () => ({
    redisClient: { isReady: false, sendCommand: jest.fn() },
}));

type Counter = Readonly<{ count: number; expiresAt: number }>;

class FakeRedis implements RateLimitRedisClient {
    readonly keys = new Map<string, Counter>();
    readonly isReady = true;

    async sendCommand(args: readonly string[]): Promise<unknown> {
        const command = args[0]?.toUpperCase();
        if (command === "EVAL") {
            // The read script has no window argument.
            return args.length === 4 ? this.read(args) : this.increment(args);
        }
        if (command === "DECR") {
            return this.decrement(args[1]);
        }
        if (command === "DEL") {
            return this.keys.delete(this.requireKey(args[1])) ? 1 : 0;
        }
        throw new Error(`Unsupported fake Redis command: ${command}`);
    }

    private read(args: readonly string[]): [number, number] {
        const current = this.keys.get(this.requireKey(args[3]));
        const ttlMs = (current?.expiresAt ?? 0) - Date.now();
        return current && ttlMs > 0 ? [current.count, ttlMs] : [0, 0];
    }

    private increment(args: readonly string[]): [number, number] {
        const key = this.requireKey(args[3]);
        const windowMs = Number(args[4]);
        const now = Date.now();
        const current = this.keys.get(key);
        const count =
            !current || current.expiresAt <= now ? 1 : current.count + 1;
        const expiresAt =
            !current || current.expiresAt <= now
                ? now + windowMs
                : current.expiresAt;
        this.keys.set(key, { count, expiresAt });
        return [count, expiresAt - now];
    }

    private decrement(keyValue: string | undefined): number {
        const key = this.requireKey(keyValue);
        const current = this.keys.get(key);
        if (!current) return -1;
        const count = current.count - 1;
        this.keys.set(key, { ...current, count });
        return count;
    }

    private requireKey(value: string | undefined): string {
        if (!value) throw new Error("Fake Redis command is missing a key");
        return value;
    }
}

function createMockLogger(): { root: Logger; scoped: jest.Mocked<Logger> } {
    const scoped: jest.Mocked<Logger> = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    scoped.child.mockReturnValue(scoped);
    const root: Logger = { ...scoped, child: jest.fn(() => scoped) };
    return { root, scoped };
}

function createApp(client: RateLimitRedisClient, max = 2) {
    const app = express();
    app.use(
        rateLimit({
            windowMs: 60_000,
            max,
            standardHeaders: true,
            legacyHeaders: false,
            ...createRedisRateLimitOptions("auth", { client }),
        }),
    );
    return app;
}

type CapturedMiddleware = (
    req: unknown,
    res: unknown,
    next: (error?: unknown) => void,
) => void;

function getAppMiddleware(
    app: express.Express,
    index: number,
): CapturedMiddleware {
    const router: unknown = Reflect.get(app, "router");
    if (
        (typeof router !== "object" && typeof router !== "function") ||
        router === null
    ) {
        throw new TypeError("Express router was not initialized");
    }
    const stack: unknown = Reflect.get(router, "stack");
    if (!Array.isArray(stack)) {
        throw new TypeError("Express router stack is unavailable");
    }
    const layer: unknown = stack[index];
    if (typeof layer !== "object" || layer === null) {
        throw new RangeError("Express middleware layer is unavailable");
    }
    const middleware: unknown = Reflect.get(layer, "handle");
    if (typeof middleware !== "function") {
        throw new TypeError("Express middleware handler is unavailable");
    }
    return middleware as CapturedMiddleware;
}

async function invokeApp(app: express.Express, index = 0): Promise<number> {
    const middleware = getAppMiddleware(app, index);
    return new Promise<number>((resolve, reject) => {
        let statusCode = 200;
        const req = {
            app,
            headers: {},
            ip: "203.0.113.10",
            method: "GET",
            originalUrl: "/",
            path: "/",
        };
        type FakeResponse = {
            headersSent: boolean;
            setHeader: jest.Mock;
            getHeader: jest.Mock;
            once: jest.Mock;
            status: jest.Mock<FakeResponse, [number]>;
            send: jest.Mock<void, []>;
        };
        const res: FakeResponse = {
            headersSent: false,
            setHeader: jest.fn(),
            getHeader: jest.fn(),
            once: jest.fn(),
            status: jest.fn((nextStatus: number): FakeResponse => {
                statusCode = nextStatus;
                return res;
            }),
            send: jest.fn(() => resolve(statusCode)),
        };
        middleware(req, res, (error?: unknown) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(204);
        });
    });
}

describe("Redis rate-limit store", () => {
    it("supports decrementing and resetting a counter", async () => {
        const redis = new FakeRedis();
        const { store: configuredStore } = createRedisRateLimitOptions("auth", {
            client: redis,
        });
        const store = configuredStore as Store;
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
        await store.decrement("client-1");
        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
        await store.resetKey("client-1");
        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
    });

    it.each([
        ["Redis", () => new FakeRedis()],
        [
            "the memory fallback",
            () => ({ isReady: false, sendCommand: jest.fn() }),
        ],
    ])(
        "reads a counter in %s without counting a hit",
        async (_name, client) => {
            const { store } = createRedisRateLimitOptions("auth", {
                client: client(),
                fallback: "memory",
                logger: createMockLogger().root,
            });
            store.init?.({
                windowMs: 60_000,
                limit: 2,
            } as ExpressRateLimitOptions);

            await expect(store.get("client-1")).resolves.toBeUndefined();
            const { resetTime } = await store.increment("client-1");

            for (let read = 0; read < 2; read += 1) {
                const counter = await store.get("client-1");
                expect(counter?.totalHits).toBe(1);
                expect(counter?.resetTime).toBeInstanceOf(Date);
                expect(counter!.resetTime!.getTime()).toBeLessThanOrEqual(
                    resetTime!.getTime() + 1_000,
                );
            }
        },
    );

    it("adds fallback hits while Redis accepts reads but no writes", async () => {
        let sharedHits = 0;
        const { store } = createRedisRateLimitOptions("auth", {
            client: {
                isReady: true,
                sendCommand: async (args) => {
                    if (args.length === 4) return [sharedHits, 30_000];
                    throw new Error("MISCONF Redis cannot write");
                },
            },
            fallback: "memory",
            logger: createMockLogger().root,
        });
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        await store.increment("client-1");

        await expect(store.get("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
        sharedHits = 29;
        await expect(store.get("client-1")).resolves.toMatchObject({
            totalHits: 30,
        });
    });

    it("does not read fallback hits from outside the window", async () => {
        let currentTime = 1_000;
        const { store } = createRedisRateLimitOptions("auth", {
            client: { isReady: false, sendCommand: jest.fn() },
            fallback: "memory",
            logger: createMockLogger().root,
            now: () => currentTime,
        });
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        await store.increment("client-1");
        currentTime += 60_000;

        await expect(store.get("client-1")).resolves.toBeUndefined();
    });

    it("enforces one combined budget across separate app instances", async () => {
        const redis = new FakeRedis();
        const firstApp = createApp(redis);
        const secondApp = createApp(redis);

        await expect(invokeApp(firstApp)).resolves.toBe(204);
        await expect(invokeApp(secondApp)).resolves.toBe(204);
        await expect(invokeApp(firstApp)).resolves.toBe(429);

        expect([...redis.keys.keys()]).toEqual(["rl:auth:203.0.113.10"]);
    });

    it("keeps limiter namespaces independent", async () => {
        const redis = new FakeRedis();
        const app = express();
        app.use(
            "/auth",
            rateLimit({
                windowMs: 60_000,
                max: 1,
                ...createRedisRateLimitOptions("auth", { client: redis }),
            }),
        );
        app.use(
            "/oidc",
            rateLimit({
                windowMs: 60_000,
                max: 1,
                ...createRedisRateLimitOptions("oidc-flow", { client: redis }),
            }),
        );

        await expect(invokeApp(app)).resolves.toBe(204);
        await expect(invokeApp(app, 1)).resolves.toBe(204);

        expect([...redis.keys.keys()].sort()).toEqual([
            "rl:auth:203.0.113.10",
            "rl:oidc-flow:203.0.113.10",
        ]);
    });

    it("uses the memory fallback to enforce the configured limit when Redis rejects commands", async () => {
        const client: RateLimitRedisClient = {
            isReady: true,
            sendCommand: jest.fn().mockRejectedValue(new Error("Redis down")),
        };
        const { root, scoped } = createMockLogger();
        const app = express();
        const storeOptions = {
            client,
            logger: root,
            fallback: "memory" as const,
        };
        app.use(
            rateLimit({
                windowMs: 60_000,
                max: 2,
                ...createRedisRateLimitOptions("auth", storeOptions),
            }),
        );
        await expect(invokeApp(app)).resolves.toBe(204);
        await expect(invokeApp(app)).resolves.toBe(204);
        await expect(invokeApp(app)).resolves.toBe(429);

        expect(scoped.warn).toHaveBeenCalledTimes(1);
        expect(scoped.warn).toHaveBeenCalledWith(
            "Redis rate-limit store unavailable; using memory fallback",
            expect.objectContaining({
                limiter: "auth",
                fallback: "memory",
                error: "Error: Redis down",
            }),
        );
    });

    it("returns to Redis-only counters after Redis recovers", async () => {
        let redisReady = false;
        const sendCommand = jest.fn().mockResolvedValue([1, 60_000]);
        const client: RateLimitRedisClient = {
            get isReady() {
                return redisReady;
            },
            sendCommand,
        };
        const { root } = createMockLogger();
        const storeOptions = {
            client,
            fallback: "memory" as const,
            logger: root,
        };
        const memoryOptions = createRedisRateLimitOptions("auth", storeOptions);
        const { store: configuredStore } = memoryOptions;
        const store = configuredStore as Store;
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        expect(memoryOptions.passOnStoreError).toBe(false);

        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
        redisReady = true;
        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });

        expect(sendCommand).toHaveBeenCalledTimes(1);
        expect(sendCommand).toHaveBeenCalledWith(
            expect.arrayContaining(["rl:auth:client-1"]),
            expect.any(Object),
        );
    });

    it("evicts the least-recently-used fallback key at the 10,000-key cap", async () => {
        const client: RateLimitRedisClient = {
            isReady: false,
            sendCommand: jest.fn(),
        };
        const { root } = createMockLogger();
        const storeOptions = {
            client,
            fallback: "memory" as const,
            logger: root,
        };
        const { store: configuredStore } = createRedisRateLimitOptions(
            "auth",
            storeOptions,
        );
        const store = configuredStore as Store;
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        await store.increment("oldest");
        for (let index = 0; index < 9_999; index += 1) {
            await store.increment(`client-${index}`);
        }
        await store.increment("overflow");

        await expect(store.increment("oldest")).resolves.toMatchObject({
            totalHits: 1,
        });
    });

    it("expires fallback counters at the configured window", async () => {
        let currentTime = 1_000;
        const client: RateLimitRedisClient = {
            isReady: false,
            sendCommand: jest.fn(),
        };
        const { root } = createMockLogger();
        const storeOptions = {
            client,
            fallback: "memory" as const,
            logger: root,
            now: () => currentTime,
        };
        const { store: configuredStore } = createRedisRateLimitOptions(
            "auth",
            storeOptions,
        );
        const store = configuredStore as Store;
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        await store.increment("client-1");
        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 2,
        });
        currentTime += 60_000;

        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 1,
        });
    });

    it("retains only hits inside the sliding window", async () => {
        let currentTime = 1_000;
        const client: RateLimitRedisClient = {
            isReady: false,
            sendCommand: jest.fn(),
        };
        const { root } = createMockLogger();
        const storeOptions = {
            client,
            fallback: "memory" as const,
            logger: root,
            now: () => currentTime,
        };
        const { store: configuredStore } = createRedisRateLimitOptions(
            "auth",
            storeOptions,
        );
        const store = configuredStore as Store;
        store.init?.({
            windowMs: 60_000,
            limit: 2,
        } as ExpressRateLimitOptions);

        await store.increment("client-1");
        currentTime += 50_000;
        await store.increment("client-1");
        currentTime += 11_000;

        await expect(store.increment("client-1")).resolves.toMatchObject({
            totalHits: 2,
        });
    });

    it("keeps the default open fallback unchanged", async () => {
        const client: RateLimitRedisClient = {
            isReady: true,
            sendCommand: jest.fn().mockRejectedValue(new Error("Redis down")),
        };
        const { root, scoped } = createMockLogger();
        const app = express();
        const openOptions = createRedisRateLimitOptions("auth", {
            client,
            logger: root,
        });
        app.use(
            rateLimit({
                windowMs: 60_000,
                max: 1,
                ...openOptions,
            }),
        );

        expect(openOptions.passOnStoreError).toBe(true);
        await expect(invokeApp(app)).resolves.toBe(204);
        await expect(invokeApp(app)).resolves.toBe(204);

        expect(scoped.warn).toHaveBeenCalledTimes(1);
        expect(scoped.warn).toHaveBeenCalledWith(
            "Redis rate-limit store unavailable; using open fallback",
            expect.objectContaining({
                limiter: "auth",
                fallback: "open",
                error: "Error: Redis down",
            }),
        );
    });

    it("fails open before the shared Redis client is ready", async () => {
        const client: RateLimitRedisClient = {
            isReady: false,
            sendCommand: jest.fn(),
        };
        const { root, scoped } = createMockLogger();
        const app = express();
        app.use(
            rateLimit({
                windowMs: 60_000,
                max: 1,
                ...createRedisRateLimitOptions("auth", {
                    client,
                    logger: root,
                }),
            }),
        );
        await expect(invokeApp(app)).resolves.toBe(204);

        expect(client.sendCommand).not.toHaveBeenCalled();
        expect(scoped.warn).toHaveBeenCalledTimes(1);
    });

    it("bounds a hung Redis command and fails open", async () => {
        const client: RateLimitRedisClient = {
            isReady: true,
            sendCommand: jest.fn(() => new Promise(() => undefined)),
        };
        const { root, scoped } = createMockLogger();
        const app = express();
        app.use(
            rateLimit({
                windowMs: 60_000,
                max: 1,
                ...createRedisRateLimitOptions("auth", {
                    client,
                    logger: root,
                    commandTimeoutMs: 20,
                }),
            }),
        );
        await expect(invokeApp(app)).resolves.toBe(204);

        expect(scoped.warn).toHaveBeenCalledWith(
            "Redis rate-limit store unavailable; using open fallback",
            expect.objectContaining({
                limiter: "auth",
                fallback: "open",
                error: "Error: Redis rate-limit command timed out after 20ms",
            }),
        );
    });
});
