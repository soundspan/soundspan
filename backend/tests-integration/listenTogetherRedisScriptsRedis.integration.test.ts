import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { DeterministicRedisServer } from "../src/services/__tests__/support/deterministicRedis";
import {
    LISTEN_TOGETHER_ACQUIRE_LEASE_SCRIPT as acquire,
    LISTEN_TOGETHER_RENEW_LEASE_SCRIPT as renew,
    LISTEN_TOGETHER_RELEASE_LEASE_SCRIPT as release,
    LISTEN_TOGETHER_VALIDATE_LEASE_SCRIPT as validate,
    LISTEN_TOGETHER_SET_SNAPSHOT_SCRIPT as save,
    LISTEN_TOGETHER_DELETE_SNAPSHOT_SCRIPT as remove,
    LISTEN_TOGETHER_CLAIM_FENCE_SCRIPT as claim,
    LISTEN_TOGETHER_VALIDATE_PUBLICATION_SCRIPT as publish,
} from "../src/services/listenTogetherRedisScripts";
import { isolatedRedisClient } from "./isolatedRedis";

const url = process.env.INTEGRATION_REDIS_URL;
const withRedis = url ? describe : describe.skip;
const prefix = "test:listen-together:" + randomUUID();
const lock = prefix + ":lock";
const counter = prefix + ":counter";
const fence = prefix + ":fence";
const snapshot = prefix + ":snapshot";
const leaseKeys = [lock, counter];
const stateKeys = [snapshot, fence, counter];
const fenceKeys = [fence, counter];
const ttlSeconds = "10";

function payload(stateVersion: number, serverTime: number) {
    return JSON.stringify({ playback: { stateVersion, serverTime } });
}

withRedis("Listen Together Lua and deterministic Redis parity", () => {
    let redis: Redis;
    let model: DeterministicRedisServer;

    beforeAll(() => {
        redis = isolatedRedisClient(url);
    });
    beforeEach(() => {
        model = new DeterministicRedisServer();
    });
    afterEach(async () => {
        await redis.del(lock, ...stateKeys);
    });
    afterAll(async () => {
        await redis.quit();
    });

    async function check(
        script: string,
        keys: string[],
        argv: string[],
        expected: number | number[],
    ) {
        const reply = await redis.eval(script, keys.length, ...keys, ...argv);
        expect(reply).toEqual(expected);
        expect(model.evaluate(script, keys, argv)).toEqual(reply);
    }

    async function store(
        version: number,
        time: number,
        token: string,
        expected: number,
    ) {
        await check(
            save,
            stateKeys,
            [
                payload(version, time),
                ttlSeconds,
                String(version),
                String(time),
                token,
            ],
            expected,
        );
    }

    it("requires the owner for renewal and release and the current token for validation", async () => {
        await check(acquire, leaseKeys, ["a", "5000"], [1, 1]);
        await check(acquire, leaseKeys, ["b", "5000"], [0, 0]);
        await check(validate, leaseKeys, ["b", "1"], 0);
        await check(validate, leaseKeys, ["a", "2"], 0);
        await check(validate, leaseKeys, ["a", "1"], 1);
        await check(renew, [lock], ["b", "10000"], 0);
        expect(await redis.pttl(lock)).toBeLessThanOrEqual(5000);
        await check(renew, [lock], ["a", "10000"], 1);
        expect(await redis.pttl(lock)).toBeGreaterThan(5000);
        await check(release, [lock], ["b"], 0);
        await check(release, [lock], ["a"], 1);
        expect(await redis.get(lock)).toBeNull();
        await check(validate, leaseKeys, ["a", "1"], 0);
    });

    it("allocates the next token after lease expiry", async () => {
        await check(acquire, leaseKeys, ["a", "5000"], [1, 1]);
        expect(await redis.pttl(lock)).toBeGreaterThan(0);
        expect(await redis.pexpire(lock, 1)).toBe(1);
        model.expire(lock, 1);
        model.advanceBy(10);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(await redis.pttl(lock)).toBe(-2);
        await check(acquire, leaseKeys, ["b", "5000"], [1, 2]);
        await check(release, [lock], ["a"], 0);
        await check(validate, leaseKeys, ["b", "2"], 1);
    });

    it("orders snapshots by version then time and guards deletion across lease changes", async () => {
        await store(1, 10, "1", 0);
        await store(1, 10, "0", 1);
        await check(acquire, leaseKeys, ["a", "5000"], [1, 1]);
        await store(2, 9, "1", 1);
        await store(1, 20, "1", 0);
        await store(2, 8, "1", 0);
        await store(2, 9, "1", 1);
        await store(2, 10, "1", 1);
        expect(await redis.pttl(snapshot)).toBeGreaterThan(0);
        expect(await redis.pttl(fence)).toBeGreaterThan(0);
        await check(release, [lock], ["a"], 1);
        await check(acquire, leaseKeys, ["b", "5000"], [1, 2]);
        await store(3, 20, "1", 0);
        await check(remove, stateKeys, [ttlSeconds, "1"], 0);
        expect(await redis.get(snapshot)).toBe(payload(2, 10));
        await check(remove, stateKeys, [ttlSeconds, "2"], 1);
        expect(await redis.get(snapshot)).toBeNull();
        expect(await redis.get(fence)).toBe("2");
    });

    it("never lowers a persisted fence even if the counter is lost", async () => {
        await check(claim, fenceKeys, [ttlSeconds, "1"], 0);
        await check(claim, fenceKeys, [ttlSeconds, "0"], 1);
        await check(acquire, leaseKeys, ["a", "5000"], [1, 1]);
        await check(claim, fenceKeys, [ttlSeconds, "2"], 0);
        await check(claim, fenceKeys, [ttlSeconds, "1"], 1);
        await check(claim, fenceKeys, [ttlSeconds, "1"], 1);
        expect(await redis.del(counter)).toBe(model.delete(counter));
        await check(remove, stateKeys, [ttlSeconds, "1"], 0);
        await check(publish, stateKeys, ["1", "group-membership", "0", "0"], 0);
        await check(claim, fenceKeys, [ttlSeconds, "0"], 0);
        await store(1, 10, "0", 0);
        await check(remove, stateKeys, [ttlSeconds, "0"], 0);
        expect(await redis.get(fence)).toBe("1");
    });

    it("rejects corrupt snapshots and defaults absent playback ordering to zero", async () => {
        await check(claim, fenceKeys, [ttlSeconds, "0"], 1);
        const event = ["0", "group-snapshot", "0", "0"];
        await redis.set(snapshot, "{", "EX", ttlSeconds);
        model.write(snapshot, "{", Number(ttlSeconds) * 1000);
        await check(publish, stateKeys, event, 0);
        await store(1, 10, "0", 1);

        await redis.set(snapshot, "{}", "EX", ttlSeconds);
        model.write(snapshot, "{}", Number(ttlSeconds) * 1000);
        await check(publish, stateKeys, event, 0);
        await store(0, 0, "0", 1);

        const emptyPlayback = JSON.stringify({ playback: {} });
        await redis.set(snapshot, emptyPlayback, "EX", ttlSeconds);
        model.write(snapshot, emptyPlayback, Number(ttlSeconds) * 1000);
        await check(publish, stateKeys, event, 1);
        await store(0, 0, "0", 1);
    });

    it("checks publication authority, exact playback order and group termination", async () => {
        await check(acquire, leaseKeys, ["a", "5000"], [1, 1]);
        await check(publish, stateKeys, ["1", "group-membership", "0", "0"], 0);
        await store(2, 10, "1", 1);
        await check(publish, stateKeys, ["1", "group-membership", "0", "0"], 1);
        await check(publish, stateKeys, ["1", "group-snapshot", "2", "10"], 1);
        await check(publish, stateKeys, ["1", "group-snapshot", "1", "10"], 0);
        await check(publish, stateKeys, ["1", "group-snapshot", "2", "9"], 0);
        await check(publish, stateKeys, ["1", "group-ended", "0", "0"], 0);
        await check(release, [lock], ["a"], 1);
        await check(acquire, leaseKeys, ["b", "5000"], [1, 2]);
        await check(publish, stateKeys, ["1", "group-snapshot", "2", "10"], 0);
        await check(publish, stateKeys, ["2", "group-membership", "0", "0"], 0);
        await check(remove, stateKeys, [ttlSeconds, "2"], 1);
        await check(publish, stateKeys, ["2", "group-ended", "0", "0"], 1);
        await check(publish, stateKeys, ["2", "group-snapshot", "2", "10"], 0);
    });
});
