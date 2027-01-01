import type { Client } from "pg";
import { rssParserService } from "../src/services/rssParser";
import { prisma } from "../src/utils/db";
import { shutdownSchedulerClaimRedis } from "../src/utils/schedulerClaim";
import { processPodcastFeedRefresh } from "../src/workers/processors/podcastFeedRefreshProcessor";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const redisUrl = process.env.INTEGRATION_REDIS_URL;
jest.mock("../src/utils/ioredis", () => ({
    createIORedisClient: () => {
        const url = process.env.INTEGRATION_REDIS_URL;
        if (!url) return {};
        const { isolatedRedisClient } =
            jest.requireActual<typeof import("./isolatedRedis")>(
                "./isolatedRedis",
            );
        const client = isolatedRedisClient(url);
        client.options.keyPrefix = `test:podcast-refresh:${process.pid}:${Date.now()}:`;
        return client;
    },
}));
jest.mock("../src/services/rssParser", () => ({
    rssParserService: { parseFeed: jest.fn() },
    RSSFeedNotModifiedError: class extends Error {},
}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const withServices =
    integrationUrl && redisUrl && name ? describe : describe.skip;
const parse = jest.mocked(rssParserService.parseFeed);
const MINUTE_MS = 60_000;

const feedUrl = (id: string) => `https://media.invalid/${id}`;
const requested = () => parse.mock.calls.map(([url]) => url);

async function seed(id: string, ageMinutes: number) {
    await prisma.podcast.create({
        data: {
            id,
            feedUrl: feedUrl(id),
            title: id,
            lastRefreshed: new Date(Date.now() - ageMinutes * MINUTE_MS),
        },
    });
}

const reply = (url: string) => ({
    podcast: { title: "Updated" },
    feedMetadata: {},
    episodes: [
        {
            guid: `${url}#1`,
            title: "New episode",
            audioUrl: `${url}/1.mp3`,
            duration: 120,
            publishedAt: new Date("2026-02-22T00:00:00Z"),
        },
    ],
});

const episodes = (podcastId: string) =>
    prisma.podcastEpisode.count({ where: { podcastId } });

withServices("scheduled podcast refresh on PostgreSQL and Redis", () => {
    let admin: Client;
    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, name!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
        parse.mockReset().mockImplementation(async (url) => reply(url));
        await prisma.podcast.deleteMany();
    });
    afterAll(async () => {
        await shutdownSchedulerClaimRedis();
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("refreshes due feeds past a broken one and skips a feed that is not due", async () => {
        await seed("a-broken", 90);
        await seed("b-due", 61);
        await seed("c-recent", 59);
        parse.mockImplementation(async (url) => {
            if (url === feedUrl("a-broken")) throw new Error("no feed");
            return reply(url);
        });

        await expect(processPodcastFeedRefresh()).resolves.toBe(true);
        expect(requested()).toEqual([feedUrl("a-broken"), feedUrl("b-due")]);
        expect(await episodes("b-due")).toBe(1);

        // The refreshed feed waits for its next hour. The broken one stays due.
        parse.mockClear();
        await processPodcastFeedRefresh();
        expect(requested()).toEqual([feedUrl("a-broken")]);
    });

    it("leaves a feed to the worker that is refreshing it", async () => {
        await seed("shared", 90);
        let release!: () => void;
        const response = new Promise<void>((resolve) => {
            release = resolve;
        });
        let started!: () => void;
        const requestedFeed = new Promise<void>((resolve) => {
            started = resolve;
        });
        parse.mockImplementation(async (url) => {
            started();
            await response;
            return reply(url);
        });

        const first = processPodcastFeedRefresh();
        await requestedFeed;
        await expect(processPodcastFeedRefresh()).resolves.toBe(false);
        release();
        await expect(first).resolves.toBe(true);
        expect(requested()).toEqual([feedUrl("shared")]);
        expect(await episodes("shared")).toBe(1);
    });
});
