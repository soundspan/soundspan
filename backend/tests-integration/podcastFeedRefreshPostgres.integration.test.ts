import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { refreshPodcastFeed } from "../src/routes/podcasts";
import {
    rssParserService,
    RSSFeedNotModifiedError,
} from "../src/services/rssParser";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => ({
    requireAuth: jest.fn(),
    requireAuthOrToken: jest.fn(),
}));
jest.mock("../src/services/podcastCache", () => ({ podcastCacheService: {} }));
jest.mock("../src/services/rssParser", () => ({
    rssParserService: { parseFeed: jest.fn() },
    RSSFeedNotModifiedError: class extends Error {
        constructor(
            readonly etag?: string,
            readonly lastModified?: string,
        ) {
            super("Not modified");
        }
    },
}));
jest.mock("../src/utils/redis", () => ({ redisClient: {} }));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const withPostgres = integrationUrl && name ? describe : describe.skip;
const parse = jest.mocked(rssParserService.parseFeed);
const episode = {
    guid: "episode-1",
    title: "First",
    audioUrl: "https://media.invalid/1.mp3",
    duration: 120,
    publishedAt: new Date("2026-02-22T00:00:00Z"),
};
const changed = {
    podcast: { title: "Updated" },
    feedMetadata: { etag: "fresh" },
    episodes: [episode],
};

async function seed(id: string) {
    return prisma.podcast.create({
        data: {
            id,
            feedUrl: "https://media.invalid/" + id,
            title: "Original",
            feedEtag: "initial",
            lastRefreshed: new Date("2025-01-01T00:00:00.000Z"),
        },
    });
}

withPostgres("podcast feed commits against PostgreSQL", () => {
    let admin: Client;
    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, name!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("resolves concurrent refreshes with one consistent feed result", async () => {
        const first = await seed("concurrent");
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        parse
            .mockImplementationOnce(async () => {
                await barrier;
                return changed;
            })
            .mockImplementationOnce(async () => {
                release();
                return {
                    podcast: { title: "Other" },
                    feedMetadata: { etag: "other" },
                    episodes: [{ ...episode, guid: "other" }],
                };
            });
        const results = await Promise.all([
            refreshPodcastFeed(first.id),
            refreshPodcastFeed(first.id),
        ]);
        expect(results).toEqual(
            expect.arrayContaining([
                { newEpisodesCount: 1, totalEpisodes: 1 },
                { newEpisodesCount: 0, totalEpisodes: 1 },
            ]),
        );
        const row = await prisma.podcast.findUniqueOrThrow({
            where: { id: first.id },
            select: {
                title: true,
                feedEtag: true,
                episodes: { select: { guid: true } },
            },
        });
        expect([
            {
                title: "Updated",
                feedEtag: "fresh",
                episodes: [{ guid: episode.guid }],
            },
            {
                title: "Other",
                feedEtag: "other",
                episodes: [{ guid: "other" }],
            },
        ]).toContainEqual(row);
    });

    it("rolls back feed validators after a failed episode insert so the next refresh can recover", async () => {
        const first = await seed("failed");
        parse.mockResolvedValueOnce({
            ...changed,
            episodes: [{ ...episode, episodeNumber: 2 ** 31 }],
        });
        await expect(refreshPodcastFeed(first.id)).rejects.toThrow();
        const saved = await prisma.podcast.findUniqueOrThrow({
            where: { id: first.id },
        });
        parse.mockImplementationOnce(async (_url, options) => {
            if (options?.headers?.["if-none-match"] === "fresh")
                throw new RSSFeedNotModifiedError("fresh");
            return changed;
        });
        const retry = await refreshPodcastFeed(first.id);
        expect(
            await prisma.podcastEpisode.count({
                where: { podcastId: first.id },
            }),
        ).toBe(1);
        expect(saved.feedEtag).toBe(first.feedEtag);
        expect(saved.title).toBe(first.title);
        expect(saved.lastRefreshed).toEqual(first.lastRefreshed);
        expect(saved.episodeCount).toBe(0);
        expect(retry).toEqual({ newEpisodesCount: 1, totalEpisodes: 1 });
        expect(parse).toHaveBeenLastCalledWith(first.feedUrl, {
            headers: { "if-none-match": "initial" },
        });
    });

    it("counts inserts by GUID without losing the feed count", async () => {
        const first = await seed("duplicate");
        parse.mockResolvedValueOnce({
            ...changed,
            episodes: [episode, episode],
        });
        await expect(refreshPodcastFeed(first.id)).resolves.toEqual({
            newEpisodesCount: 1,
            totalEpisodes: 2,
        });
        const saved = await prisma.podcast.findUniqueOrThrow({
            where: { id: first.id },
        });
        expect(saved.feedEtag).toBe("fresh");
        expect(saved.episodeCount).toBe(2);
        expect(
            await prisma.podcastEpisode.count({
                where: { podcastId: first.id },
            }),
        ).toBe(1);
    });

    it("does not replace a feed with a response for its old URL", async () => {
        const first = await seed("moved");
        parse.mockImplementationOnce(async () => {
            await prisma.podcast.update({
                where: { id: first.id },
                data: { feedUrl: "https://media.invalid/replacement" },
            });
            return changed;
        });
        await expect(refreshPodcastFeed(first.id)).rejects.toThrow();
        expect(
            await prisma.podcastEpisode.count({
                where: { podcastId: first.id },
            }),
        ).toBe(0);
        const saved = await prisma.podcast.findUniqueOrThrow({
            where: { id: first.id },
        });
        expect(saved.feedEtag).toBe("initial");
    });

    it("guards two responses in the same millisecond with unchanged validators", async () => {
        const first = await seed("same-millisecond");
        const clock = jest
            .spyOn(Date, "now")
            .mockReturnValue(first.lastRefreshed.getTime());
        try {
            parse.mockImplementationOnce(async () => {
                parse.mockResolvedValueOnce({
                    ...changed,
                    feedMetadata: { etag: "initial" },
                });
                await refreshPodcastFeed(first.id);
                return {
                    ...changed,
                    episodes: [{ ...episode, guid: "older" }],
                };
            });
            await expect(refreshPodcastFeed(first.id)).resolves.toEqual({
                newEpisodesCount: 0,
                totalEpisodes: 1,
            });
            expect(
                await prisma.podcastEpisode.count({
                    where: { podcastId: first.id },
                }),
            ).toBe(1);
            const saved = await prisma.podcast.findUniqueOrThrow({
                where: { id: first.id },
            });
            expect(saved.lastRefreshed.getTime()).toBe(
                first.lastRefreshed.getTime() + 1,
            );
        } finally {
            clock.mockRestore();
        }
    });

    it.each(["changed", "unchanged"])(
        "keeps the newer refresh when a delayed %s response arrives",
        async (response) => {
            const first = await seed(response);
            parse.mockImplementationOnce(async () => {
                parse.mockResolvedValueOnce(changed);
                await refreshPodcastFeed(first.id);
                if (response === "unchanged")
                    throw new RSSFeedNotModifiedError("obsolete");
                return {
                    podcast: { title: "Older" },
                    feedMetadata: { etag: "obsolete" },
                    episodes: [{ ...episode, guid: "older" }],
                };
            });
            const [outcome] = await Promise.allSettled([
                refreshPodcastFeed(first.id),
            ]);
            const current = await prisma.podcast.findUniqueOrThrow({
                where: { id: first.id },
            });
            expect(current.feedEtag).toBe("fresh");
            expect(current.title).toBe("Updated");
            expect(outcome.status).toBe("fulfilled");
            expect(
                await prisma.podcastEpisode.count({
                    where: { podcastId: first.id },
                }),
            ).toBe(1);
        },
    );
});
