import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { isolatedRedisClient } from "./isolatedRedis";
import { commitEnrichmentChange } from "../src/services/enrichmentCommit";

const url = process.env.INTEGRATION_REDIS_URL;
const withRedis = url ? describe : describe.skip;
const key = "test:enrichment:" + randomUUID();
const claim = { key: key + ":claim", token: randomUUID() };
const channels: [string, string] = [key + ":events", key + ":audio"];
const seen: string[] = [];
const initial = JSON.stringify({ status: "running", progress: 1 });
const paused = JSON.stringify({ status: "paused", progress: 1 });
const stopping = JSON.stringify({ status: "stopping", progress: 1 });
const pause = {
    key,
    expected: initial,
    next: paused,
    command: "pause" as const,
    channels,
};

withRedis("enrichment control order on Redis", () => {
    let api: Redis;
    let worker: Redis;
    let subscriber: Redis;
    beforeAll(async () => {
        api = isolatedRedisClient(url);
        worker = isolatedRedisClient(url);
        subscriber = isolatedRedisClient(url);
        subscriber.on("message", (channel, message) =>
            seen.push(channel + " " + message),
        );
        await subscriber.subscribe(...channels);
    });

    beforeEach(async () => {
        seen.length = 0;
        await api.set(key, initial);
    });

    afterAll(async () => {
        try {
            if (api) await api.del(key, claim.key);
        } finally {
            for (const client of [api, worker, subscriber])
                client?.disconnect();
        }
    });

    it("repairs only the observed invalid value under the current startup claim", async () => {
        const repair = {
            key,
            expected: "broken",
            next: initial,
            startupClaim: claim,
        };
        await api.set(key, repair.expected);
        await api.set(claim.key, "other-worker");
        await expect(commitEnrichmentChange(worker, repair)).rejects.toThrow(
            "Enrichment state changed",
        );
        expect(await api.get(key)).toBe("broken");
        await api.set(claim.key, claim.token);
        await api.set(key, paused);
        await expect(commitEnrichmentChange(worker, repair)).rejects.toThrow(
            "Enrichment state changed",
        );
        expect(await api.get(key)).toBe(paused);
        await api.del(key);
        await expect(
            commitEnrichmentChange(worker, { ...repair, expected: "" }),
        ).rejects.toThrow("Enrichment state changed");
        expect(await api.get(key)).toBeNull();
        await api.set(key, "");
        await commitEnrichmentChange(worker, { ...repair, expected: "" });
        expect(await api.get(key)).toBe(initial);
    });

    it("recognizes an applied command after a lost reply without publishing twice", async () => {
        await commitEnrichmentChange(api, pause);
        await commitEnrichmentChange(worker, pause);
        await subscriber.ping();
        expect(await worker.get(key)).toBe(paused);
        expect(seen).toEqual(channels.map((channel) => channel + " pause"));
    });

    it("cannot repeat pause after a later stop", async () => {
        await commitEnrichmentChange(api, pause);
        await commitEnrichmentChange(worker, {
            ...pause,
            expected: paused,
            next: stopping,
            command: "stop",
        });
        await expect(commitEnrichmentChange(api, pause)).rejects.toThrow();
        await subscriber.ping();
        expect(await api.get(key)).toBe(stopping);
        expect(seen).toEqual(
            ["pause", "stop"].flatMap((command) =>
                channels.map((channel) => channel + " " + command),
            ),
        );
    });

    it("keeps later controls when a worker tries to persist an older snapshot", async () => {
        await commitEnrichmentChange(api, pause);
        const tick = {
            key,
            expected: initial,
            next: JSON.stringify({ status: "running", progress: 2 }),
        };
        await expect(commitEnrichmentChange(worker, tick)).rejects.toThrow();
        expect(await worker.get(key)).toBe(paused);
    });

    it("compares absence and clears only the observed value", async () => {
        const clear = { key, expected: initial, next: null };
        await commitEnrichmentChange(api, clear);
        await commitEnrichmentChange(api, clear);
        expect(await worker.get(key)).toBeNull();
        await commitEnrichmentChange(worker, {
            key,
            expected: null,
            next: stopping,
        });
        await expect(commitEnrichmentChange(api, clear)).rejects.toThrow();
        await subscriber.ping();
        expect(seen).toEqual([]);
        expect(await api.get(key)).toBe(stopping);
    });
});
