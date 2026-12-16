import express from "express";
import request from "supertest";
import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { rssParserService } from "../src/services/rssParser";
import podcasts from "../src/routes/podcasts";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => ({
    requireAuth: jest.fn(),
    requireAuthOrToken: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/services/podcastCache", () => ({ podcastCacheService: {} }));
jest.mock("../src/services/rssParser", () => ({
    rssParserService: { parseFeed: jest.fn() },
    RSSFeedNotModifiedError: class extends Error {},
}));
jest.mock("../src/utils/redis", () => ({ redisClient: {} }));

const url = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && name ? describe : describe.skip;
const parse = jest.mocked(rssParserService.parseFeed);
const app = express();
app.use(express.json());
app.use(
    "/podcasts/:listener",
    (req, _res, next) => {
        Object.assign(req, { user: { id: req.params.listener } });
        next();
    },
    podcasts,
);

const episode = {
    guid: "first",
    title: "Episode",
    audioUrl: "https://media.invalid/first.mp3",
    duration: 120,
    publishedAt: new Date("2026-01-02T00:00:00Z"),
};
const feed = {
    podcast: { title: "Example feed" },
    feedMetadata: { etag: "first" },
    episodes: [episode],
};
const feedUrl = "https://media.invalid/podcast.xml";

function subscribe(listener: string, source = feedUrl) {
    return request(app)
        .post("/podcasts/" + listener + "/subscribe")
        .send({ feedUrl: source });
}

async function storedFeed() {
    return prisma.podcast.findUnique({
        where: { feedUrl },
        select: {
            feedEtag: true,
            episodeCount: true,
            episodes: { select: { guid: true } },
            subscriptions: {
                select: { userId: true },
                orderBy: { userId: "asc" },
            },
        },
    });
}

suite("podcast subscription transactions", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !name) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, name);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.user.createMany({
            data: [
                { id: "a", username: "a" },
                { id: "b", username: "b" },
            ],
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });
    beforeEach(() => {
        parse.mockReset().mockResolvedValue(feed);
    });
    afterEach(async () => {
        await prisma.podcast.deleteMany();
    });

    it("rolls the feed back after an invalid episode so retry imports the episode", async () => {
        parse.mockResolvedValueOnce({
            ...feed,
            episodes: [{ ...episode, episodeNumber: 2 ** 31 }],
        });
        const failed = await subscribe("a");
        expect(failed.status).toBe(500);
        const partial = await storedFeed();
        expect((await subscribe("a")).status).toBe(200);
        expect(await storedFeed()).toEqual({
            feedEtag: "first",
            episodeCount: 1,
            episodes: [{ guid: "first" }],
            subscriptions: [{ userId: "a" }],
        });
        expect(partial).toBeNull();
        expect(parse).toHaveBeenCalledTimes(2);
    });

    it("leaves no feed or episodes after the listener disappears", async () => {
        const failed = await subscribe("absent");
        expect(failed.status).toBe(500);
        expect(await storedFeed()).toBeNull();
        expect(await prisma.podcastEpisode.count()).toBe(0);
    });

    it.each(["a", "b"])(
        "recovers when listener %s subscribed to the same URL during parsing",
        async (other) => {
            let winner = 0;
            parse.mockImplementationOnce(async () => {
                winner = (await subscribe(other)).status;
                return { ...feed, feedMetadata: { etag: "late" } };
            });
            const reply = await subscribe("a");
            expect(winner).toBe(200);
            expect(reply.status).toBe(200);
            expect(reply.body.message).toBe(
                other === "a"
                    ? "Already subscribed"
                    : "Subscribed successfully",
            );
            expect(await storedFeed()).toEqual({
                feedEtag: "first",
                episodeCount: 1,
                episodes: [{ guid: "first" }],
                subscriptions:
                    other === "a"
                        ? [{ userId: "a" }]
                        : [{ userId: "a" }, { userId: "b" }],
            });
        },
    );

    it("reports one new subscription across simultaneous requests for an existing feed", async () => {
        expect((await subscribe("b")).status).toBe(200);
        const results = await Promise.all(
            Array.from({ length: 6 }, () => subscribe("a")),
        );
        expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
        const messages = results.map((r) => r.body.message);
        expect(
            messages.filter((m) => m === "Subscribed successfully"),
        ).toHaveLength(1);
        expect(messages.filter((m) => m === "Already subscribed")).toHaveLength(
            5,
        );
        expect(await prisma.podcastSubscription.count()).toBe(2);
        expect(parse).toHaveBeenCalledTimes(1);
    });

    it("keeps the original feed separate on an unrelated iTunes ID collision", async () => {
        parse.mockResolvedValue({
            ...feed,
            podcast: { title: "Example feed", itunesId: "12345" },
        });
        expect((await subscribe("b")).status).toBe(200);
        const other = await subscribe("a", "https://media.invalid/unrelated");
        expect(other.status).toBe(500);
        expect(other.body).toEqual({ error: "Failed to subscribe to podcast" });
        expect((await storedFeed())?.subscriptions).toEqual([{ userId: "b" }]);
        expect(await prisma.podcast.count()).toBe(1);
    });

    it("preserves the feed count while inserting each GUID once", async () => {
        parse.mockResolvedValueOnce({ ...feed, episodes: [episode, episode] });
        expect((await subscribe("a")).status).toBe(200);
        expect(await storedFeed()).toEqual({
            feedEtag: "first",
            episodeCount: 2,
            episodes: [{ guid: "first" }],
            subscriptions: [{ userId: "a" }],
        });
    });
});
